import { assertNoCredentials } from "./content-safety.ts";
import { ServiceError, publicError } from "./errors.ts";
import { debugLog, errorDetails, errorLog } from "./debug.ts";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { answerSchema, type Answer, type Meeting, type TranscriptEntry } from "../shared/domain.ts";
import { trustedUrl } from "../security.ts";
import type { Config } from "./config.ts";
import type { Brain } from "./brain.ts";
import type { JobQueue, Store } from "./store.ts";
import type { Recall } from "./recall.ts";
import { createActionExecutor } from "./actions.ts";
import { isLeaveRequest } from "./meeting-commands.ts";

const participantSchema = z.object({ id: z.number(), name: z.string().nullable().optional() });
const utteranceSchema = z.object({
  participant: participantSchema,
  words: z
    .array(
      z.object({
        text: z.string(),
        start_timestamp: z.object({
          relative: z.number(),
          absolute: z.string().nullable().optional(),
        }),
      }),
    )
    .max(10000),
});
export const webhookSchema = z.object({
  event: z.string().max(100),
  data: z.object({
    bot: z.object({
      id: z.string().max(100),
      metadata: z.record(z.string(), z.unknown()).optional(),
    }),
    data: z.unknown().optional(),
    transcript: z.object({ id: z.string().max(100) }).optional(),
  }),
});
export type Webhook = z.infer<typeof webhookSchema>;

export class MeetingService {
  readonly store: Store;
  readonly config: Config;
  readonly brain: Brain;
  readonly recall: Recall;
  private timer?: ReturnType<typeof setInterval>;
  private readonly working = new Map<JobQueue, Promise<void>>();
  private readonly activeAnswers = new Set<string>();
  private readonly departures = new Map<string, Promise<void>>();
  private readonly answerWindows = new Map<string, { start: number; count: number }>();

  constructor(config: Config, store: Store, brain: Brain, recall: Recall) {
    this.config = config;
    this.store = store;
    const credentials = [
      config.eveKey,
      config.bridgeKey,
      config.recallApiKey,
      config.recallWebhookSecret,
      config.assemblyApiKey,
      config.openaiApiKey,
      config.linearWriteKey,
      config.githubWriteToken,
    ];
    const checked = <T>(value: T): T => {
      assertNoCredentials(value, credentials);
      return value;
    };
    this.brain = {
      answer: async (id, question) => checked(await brain.answer(id, question)),
      summarize: async (id) => checked(await brain.summarize(id)),
      analyze: async (id, question) => checked(await brain.analyze(id, question)),
    };
    this.recall = recall;
  }
  async create(title: string, url: string | null): Promise<Meeting> {
    const meeting = this.store.create(title, url);
    if (!url) return meeting;
    try {
      const bot = await this.recall.create(meeting);
      return this.store.patch(meeting.id, { botId: bot.id, status: "joining_call" });
    } catch (error) {
      this.store.patch(meeting.id, { status: "join_failed" });
      throw error;
    }
  }
  async ask(
    id: string,
    question: string,
    mode: "voice" | "chat",
    requestId = randomUUID(),
    isCurrent: () => boolean = () => true,
  ): Promise<Answer> {
    const meeting = this.store.get(id);
    if (!meeting || meeting.endedAt) throw new ServiceError("Meeting is not active", 409);
    // Handle only the current participant command, before Eve sees source content.
    // Leaving remains available while an answer is running or rate-limited.
    if (isLeaveRequest(question)) {
      if (!isCurrent()) throw new ServiceError("Request was superseded", 409);
      await this.leave(id);
      return {
        text: "The agent has left the call.",
        citations: [],
        visual: null,
        screenshare: false,
        actions: [],
      };
    }
    if (this.activeAnswers.has(id))
      throw new ServiceError("The agent is answering another question; try again shortly", 409);
    const window = this.answerWindows.get(id) ?? { start: Date.now(), count: 0 };
    if (Date.now() - window.start > 60000) {
      window.start = Date.now();
      window.count = 0;
    }
    if (window.count >= 15)
      throw new ServiceError("Meeting question limit reached; try again in a minute", 409);
    window.count++;
    this.answerWindows.set(id, window);
    this.activeAnswers.add(id);
    try {
      const answer = answerSchema.parse(await this.brain.answer(id, question));
      // Live speech can be superseded while Eve is working. Discard before any publication.
      if (!isCurrent()) throw new Error("Question was superseded");
      if (
        answer.visual?.kind === "chart" &&
        answer.visual.labels.length !== answer.visual.values.length
      )
        throw new ServiceError("Chart labels and values must match", 409);
      if (answer.visual && answer.visual.kind !== "chart")
        trustedUrl(answer.visual.url, this.config.mediaOrigins);
      if (this.store.get(id)!.endedAt) throw new ServiceError("Meeting ended while answering", 409);
      for (const proposal of answer.actions) this.store.propose(id, proposal);
      const artifact = answer.visual ? this.store.saveArtifact(id, answer.visual) : null;
      if (answer.visual) this.store.patch(id, { visual: answer.visual });
      this.store.append(id, {
        id: `answer:${requestId}`,
        speaker: "Meeting Agent",
        source: "agent",
        text: answer.text,
        timestamp: Date.now(),
        createdAt: new Date().toISOString(),
      });
      const deliveryWarnings: string[] = [];
      if (meeting.botId) {
        // Voice can still deliver the answer when an accompanying Recall post fails.
        // Chat requests must report failure instead of claiming the answer was posted.
        const deliver = async (
          operation: "chat" | "screenshare",
          send: () => Promise<void>,
          warning: string,
        ) => {
          try {
            await send();
          } catch (error) {
            errorLog("recall.delivery_failed", {
              meetingId: id,
              requestId,
              operation,
              mode,
              ...errorDetails(error),
            });
            if (mode === "chat") throw error;
            deliveryWarnings.push(warning);
          }
        };
        if (answer.visual && answer.screenshare)
          await deliver(
            "screenshare",
            () => this.recall.share(this.store.get(id)!),
            "I couldn't confirm starting the screen share.",
          );
        if (mode === "chat" || answer.visual || answer.citations.length) {
          const links = answer.citations
            .filter((c) => /^https:\/\//.test(c.url))
            .map((c) => `${c.title}: ${c.url}`)
            .join("\n");
          const visualLink = artifact
            ? `\nVisual: ${this.config.publicBaseUrl}/artifacts/${artifact.id}?key=${this.artifactKey(meeting, artifact.id)}`
            : "";
          await deliver(
            "chat",
            () =>
              this.recall.chat(
                meeting.botId!,
                `${mode === "chat" ? answer.text + "\n" : ""}${links}${visualLink}` || answer.text,
              ),
            "I couldn't confirm posting the supporting links in meeting chat.",
          );
        }
      }
      if (deliveryWarnings.length) {
        const notice = deliveryWarnings.join(" ");
        this.store.append(id, {
          id: `delivery:${requestId}`,
          speaker: "Meeting Agent",
          source: "agent",
          text: notice,
          timestamp: Date.now(),
          createdAt: new Date().toISOString(),
        });
        return { ...answer, text: `${notice}\n\n${answer.text}` };
      }
      return answer;
    } finally {
      this.activeAnswers.delete(id);
    }
  }
  artifactKey(meeting: Meeting, artifactId: string): string {
    // A separate read-only capability, never the token that can ask questions or mint voice sessions.
    return createHash("sha256")
      .update(`artifact:${artifactId}:${meeting.token}`)
      .digest("base64url");
  }
  async leave(id: string): Promise<void> {
    const meeting = this.store.get(id);
    if (!meeting) throw new ServiceError("Meeting not found", 404);
    if (meeting.endedAt) return;
    if (!meeting.botId)
      throw new ServiceError("This is a local preview; there is no bot in a call to remove.", 409);
    const pending = this.departures.get(id);
    if (pending) return pending;
    const departure = Promise.resolve().then(async () => {
      debugLog("meeting.leave_requested", { meetingId: id });
      try {
        await this.recall.leave(meeting.botId!);
        this.end(id);
        debugLog("meeting.leave_completed", { meetingId: id });
      } catch (error) {
        errorLog("meeting.leave_failed", { meetingId: id, ...errorDetails(error) });
        throw error;
      }
    });
    this.departures.set(id, departure);
    try {
      await departure;
    } finally {
      this.departures.delete(id);
    }
  }
  end(id: string) {
    const meeting = this.store.get(id)!;
    if (!meeting.endedAt)
      this.store.patch(id, { endedAt: new Date().toISOString(), status: "ended" });
    this.store.enqueue(`summarize:${id}`, "summarize", { id }, 1500);
  }
  private saveUtterance(id: string, data: unknown) {
    const parsed = utteranceSchema.parse(data);
    if (!parsed.words.length) return;
    const { relative, absolute } = parsed.words[0].start_timestamp;
    const absoluteTime = absolute ? Date.parse(absolute) : NaN;
    const meeting = this.store.get(id)!;
    const key = `recall:${parsed.participant.id}:${relative}`;
    this.store.append(
      id,
      {
        id: key,
        speaker: parsed.participant.name ?? `Participant ${parsed.participant.id}`,
        text: parsed.words.map((w) => w.text).join(" "),
        source: "recall",
        timestamp: Number.isFinite(absoluteTime)
          ? absoluteTime
          : Date.parse(meeting.createdAt) + relative * 1000,
        createdAt: new Date().toISOString(),
      },
      { replace: Number.isFinite(absoluteTime) },
    );
  }
  async handleWebhook(payload: Webhook, eventId: string) {
    let meeting = this.store.byBot(payload.data.bot.id);
    if (!meeting && typeof payload.data.bot.metadata?.app_meeting_id === "string") {
      const pending = this.store.get(payload.data.bot.metadata.app_meeting_id);
      if (pending && !pending.botId && !pending.endedAt)
        meeting = this.store.patch(pending.id, { botId: payload.data.bot.id });
    }
    if (!meeting) return; // Ignore other apps' bots in the same Recall workspace.
    if (
      payload.event === "participant_events.join" ||
      payload.event === "participant_events.leave"
    ) {
      const event = z
        .object({
          participant: participantSchema,
          timestamp: z.object({ absolute: z.iso.datetime({ offset: true }) }),
        })
        .parse(payload.data.data);
      if (event.participant.name !== "Meeting Agent") {
        this.store.recordParticipant(
          meeting.id,
          event.participant.id,
          payload.event === "participant_events.join",
          Date.parse(event.timestamp.absolute),
        );
        debugLog("meeting.participants_updated", {
          meetingId: meeting.id,
          requireAgentAddress: this.store.requiresAgentAddress(meeting.id),
        });
      }
      return;
    }
    if (payload.event === "transcript.failed")
      throw new ServiceError(
        "Recall transcription failed. Check this bot's transcript status in the Recall dashboard; saved meeting notes may be incomplete.",
      );
    if (payload.event === "transcript.data") {
      this.saveUtterance(meeting.id, payload.data.data);
      return;
    }
    if (payload.event === "transcript.done" && payload.data.transcript) {
      for (const entry of await this.recall.transcript(payload.data.transcript.id))
        this.saveUtterance(meeting.id, entry);
      if (meeting.endedAt)
        this.store.enqueue(`summarize:final:${payload.data.transcript.id}`, "summarize", {
          id: meeting.id,
        });
      return;
    }
    if (payload.event === "participant_events.chat_message") {
      const chat = z
        .object({
          participant: participantSchema,
          timestamp: z.object({ absolute: z.string() }),
          data: z.object({ text: z.string().max(12000), to: z.string() }),
        })
        .parse(payload.data.data);
      const text = chat.data.text.replace(/<[^>]*>/g, "").trim();
      if (chat.participant.name === "Meeting Agent") return;
      const entry: TranscriptEntry = {
        id: `chat:${eventId}`,
        source: "chat",
        speaker: chat.participant.name ?? "Participant",
        text,
        timestamp: Date.parse(chat.timestamp.absolute) || Date.now(),
        createdAt: new Date().toISOString(),
      };
      this.store.append(meeting.id, entry);
      // Explicit prefix avoids bot loops and responding to every participant conversation.
      if (/^@?agent\b[:,\s]*/i.test(text) && !meeting.endedAt) {
        this.store.enqueue(`chat-answer:${eventId}`, "chat", {
          id: meeting.id,
          question: text,
          eventId,
        });
      }
      return;
    }
    if (["bot.call_ended", "bot.done", "bot.fatal"].includes(payload.event)) this.end(meeting.id);
    else if (payload.event.startsWith("bot.") && !meeting.endedAt)
      this.store.patch(meeting.id, { status: payload.event.slice(4) });
  }
  async tick(): Promise<void> {
    // Slow summaries from earlier calls must not block live transcripts and meeting chat.
    await Promise.all([this.runQueue("main"), this.runQueue("summaries")]);
  }
  private async runQueue(queue: JobQueue): Promise<void> {
    const running = this.working.get(queue);
    if (running) return running;
    const job = this.store.claim(queue);
    if (!job) return;
    const startedAt = Date.now();
    let meetingId: string | undefined;
    const jobContext = () => ({
      jobId: job.id,
      kind: job.kind,
      queue,
      attempt: job.attempts + 1,
      meetingId,
      elapsedMs: Date.now() - startedAt,
    });
    const task = (async () => {
      try {
        const payload = JSON.parse(job.payload);
        meetingId = job.kind === "summarize" || job.kind === "chat" ? payload.id : undefined;
        debugLog("job.started", jobContext());
        if (job.kind === "webhook")
          await this.handleWebhook(webhookSchema.parse(payload.event), payload.eventId);
        else if (job.kind === "summarize") {
          const summary = await this.brain.summarize(payload.id);
          this.store.transaction(() => {
            this.store.patch(payload.id, { summary });
            for (const proposal of summary.actions) this.store.propose(payload.id, proposal);
          });
        } else if (job.kind === "chat") {
          await this.ask(payload.id, payload.question, "chat", payload.eventId);
        } else if (job.kind === "action") {
          const existing = this.store.action(payload.id);
          if (!existing || existing.status !== "approved")
            throw new Error("Action is not approved");
          const action = this.store.updateAction(payload.id, "running");
          try {
            this.store.updateAction(
              action.id,
              "done",
              await createActionExecutor(this.config, this.brain)(action),
            );
          } catch (error) {
            this.store.updateAction(
              action.id,
              action.proposal.kind === "analysis" ? "failed" : "uncertain",
              publicError(error),
            );
            throw error;
          }
        }
        this.store.completeJob(job.id);
        debugLog("job.completed", jobContext());
      } catch (error) {
        const message = publicError(error);
        this.store.failJob(job, message);
        errorLog("job.failed", { ...jobContext(), ...errorDetails(error), message });
        if (job.kind === "chat") {
          const { id } = JSON.parse(job.payload);
          const meeting = this.store.get(id);
          if (meeting?.botId && !meeting.endedAt) {
            try {
              await this.recall.chat(meeting.botId, message);
            } catch (deliveryError) {
              console.error(
                `Could not send the error to meeting chat: ${publicError(deliveryError)}`,
              );
            }
          }
        }
      }
    })();
    this.working.set(queue, task);
    try {
      await task;
    } finally {
      this.working.delete(queue);
    }
  }
  start() {
    this.timer = setInterval(() => {
      void this.tick();
    }, 400);
  }
  async stop() {
    clearInterval(this.timer);
    await Promise.all(this.working.values());
  }
}
