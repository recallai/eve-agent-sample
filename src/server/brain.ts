import { z } from "zod";
import { randomUUID } from "node:crypto";
import type { MessageResult } from "eve/client";
import { ServiceError, eveConnectionError, eveResponseError } from "./errors.ts";
import { debugLog, errorDetails, errorLog } from "./debug.ts";
import {
  answerSchema,
  summarySchema,
  type Answer,
  type MeetingSummary,
  type TranscriptEntry,
} from "../shared/domain.ts";
import type { Config } from "./config.ts";
import type { Store } from "./store.ts";

export interface Brain {
  answer(meetingId: string, question: string): Promise<Answer>;
  summarize(meetingId: string): Promise<MeetingSummary>;
  analyze(meetingId: string, question: string): Promise<string>;
}

/** Reuse healthy Eve sessions. Session ownership always comes from the server. */
export function createEveBrain(config: Config, store: Store): Brain {
  const serial = new Map<string, Promise<unknown>>();
  async function turn<T>(
    id: string,
    operation: "answer" | "summary" | "summary.merge" | "analysis",
    message: string,
    schema: z.ZodType<T>,
    transcript?: TranscriptEntry[],
  ): Promise<T> {
    const requestId = randomUUID();
    const queuedAt = Date.now();
    let phase = "queued";
    let sessionId = store.get(id)?.eveSessionId;
    let responseDetails: Record<string, unknown> = {};
    const context = () => ({
      requestId,
      meetingId: id,
      operation,
      sessionId,
      phase,
      elapsedMs: Date.now() - queuedAt,
    });
    debugLog("eve.queued", context());
    const progress =
      process.env.DEBUG_MEETING_AGENT === "1"
        ? setInterval(() => debugLog("eve.waiting", context()), 30000)
        : undefined;
    progress?.unref();
    const previous = serial.get(id) ?? Promise.resolve();
    const task = previous
      .catch(() => {})
      .then(async () => {
        phase = "creating_session";
        debugLog("eve.started", { ...context(), queueMs: Date.now() - queuedAt });
        const { Client } = await import("eve/client");
        const client = new Client({
          host: config.eveUrl,
          auth: { bearer: config.eveKey },
          redirect: "error",
        });
        const signal = AbortSignal.timeout(120000);
        let meeting = store.get(id)!;
        if (!meeting.eveSessionId) {
          const { session } = await client.sessions.create({ signal });
          meeting = store.patch(id, { eveSessionId: session.state.sessionId });
        }
        sessionId = meeting.eveSessionId;
        const session = client.sessions.attach(meeting.eveSessionId!);
        try {
          const clientContext = JSON.stringify({
            currentTimeUtc: new Date().toISOString(),
            meeting: { id, title: meeting.title },
            transcript: transcript ?? transcriptChunks(meetingContext(store.transcript(id))).at(-1),
            priorMeetings: store
              .search(message, id)
              .slice(0, 4)
              .map((item) => ({
                id: item.id,
                title: item.title,
                date: item.date,
                summary: item.summary?.summary.slice(0, 4000),
                completedWork: item.completedWork
                  .slice(0, 3)
                  .map((work) => ({ title: work.title, result: work.result?.slice(0, 2000) })),
              })),
          });
          let retrying = false;
          while (true) {
            phase = "sending";
            debugLog("eve.sending", { ...context(), attempt: retrying ? 2 : 1 });
            const prompt = retrying
              ? "Your previous turn did not fulfill the output schema. Finish that same request now using eve__reply with all required fields. Reuse the evidence already gathered; do not repeat source lookups just to fix the format. Explain any missing information in the answer, and do not invent findings or actions."
              : `${message}\n\nComplete this request using eve__reply with the supplied output schema, including when information is unavailable. Do not finish with a plain-text response.`;
            const response = await session.send<T>(prompt, {
              outputSchema: schema,
              clientContext,
              signal,
            });
            phase = "awaiting_answer";
            debugLog("eve.accepted", context());
            const result = await response.result();
            const failures = result.events.filter(
              (event) =>
                event.type === "step.failed" ||
                event.type === "turn.failed" ||
                event.type === "session.failed",
            );
            responseDetails = {
              attempt: retrying ? 2 : 1,
              status: result.status,
              hasResult: result.data !== undefined,
              pendingInputs: result.inputRequests.length,
              events: [...new Set(result.events.map((event) => event.type))],
              steps: result.events
                .filter((event) => event.type === "step.started")
                .map((event) => ({
                  turnId: event.data.turnId,
                  step: event.data.stepIndex,
                  model: event.data.modelId,
                })),
              failures: failures.map((event) => ({
                event: event.type,
                ...errorDetails(event.data),
              })),
            };
            debugLog("eve.response", { ...context(), ...responseDetails });
            signal.throwIfAborted();
            phase = "validating";
            // Eve rejects ordinary assistant JSON when it expects eve__reply.
            // Recover only a complete, schema-valid answer from this failed turn.
            const formatFailure =
              failures.length > 0 &&
              failures.every((event) => event.data.code === "OUTPUT_SCHEMA_NOT_FULFILLED");
            if (formatFailure && result.status === "waiting" && !result.inputRequests.length) {
              const recovered = recoverFormattedMessage(result, schema);
              if (recovered?.success) {
                debugLog("eve.format_recovered", { ...context(), ...responseDetails });
                debugLog("eve.completed", context());
                return recovered.data;
              }
              // Retry malformed or missing JSON once, within the original deadline.
              if (retrying) {
                throw new ServiceError(
                  "Eve could not return a valid answer after one formatting retry (OUTPUT_SCHEMA_NOT_FULFILLED). Check the eve.response debug output for details.",
                );
              }
              debugLog("eve.format_retry", { ...context(), ...responseDetails });
              retrying = true;
              continue;
            }
            // A completed turn normally leaves the session waiting for the next question.
            const completedResult = result.events.findLast(
              (event) => event.type === "result.completed",
            );
            const completedTurn =
              completedResult &&
              result.events.some(
                (event) =>
                  event.type === "turn.completed" &&
                  event.data.turnId === completedResult.data.turnId,
              );
            if (result.status === "failed" || !completedTurn || result.data === undefined) {
              throw eveResponseError(result);
            }
            const parsed = schema.safeParse(result.data);
            if (!parsed.success) {
              responseDetails.validationCodes = parsed.error.issues.map((issue) => issue.code);
              throw new ServiceError(
                "Eve returned an answer in an unexpected format. Check the Eve terminal and model's structured-output support.",
              );
            }
            debugLog("eve.completed", context());
            return parsed.data;
          }
        } catch (error) {
          if (signal.aborted) {
            responseDetails.timeoutPhase = phase;
            // Cancellation is cooperative. The next request must not wait on
            // this stalled session, even if Eve accepts the cancellation.
            if (store.get(id)?.eveSessionId === sessionId) {
              store.patch(id, { eveSessionId: null });
              debugLog("eve.session_retired", context());
            }
            phase = "cancelling";
            debugLog("eve.cancel_requested", context());
            // Aborting the HTTP stream alone leaves Eve's model turn running.
            try {
              const cancellation = await session.cancel({ signal: AbortSignal.timeout(5000) });
              debugLog("eve.cancel_result", { ...context(), status: cancellation.status });
            } catch (cancelError) {
              errorLog("eve.cancel_failed", { ...context(), ...errorDetails(cancelError) });
            }
            signal.throwIfAborted();
          }
          throw error;
        }
      })
      .catch((error: unknown) => {
        const failure = eveConnectionError(error);
        errorLog("eve.failed", {
          ...context(),
          ...responseDetails,
          error: errorDetails(error),
          message: failure.message,
        });
        throw failure;
      });
    serial.set(id, task);
    try {
      return await task;
    } finally {
      clearInterval(progress);
      if (serial.get(id) === task) serial.delete(id);
    }
  }
  return {
    answer: (id, question) => turn(id, "answer", question, answerSchema),
    async summarize(id) {
      const transcript = meetingContext(store.transcript(id));
      const chunks = transcriptChunks(transcript);
      const notes: MeetingSummary[] = [];
      for (const [index, chunk] of chunks.entries()) {
        notes.push(
          await turn(
            id,
            "summary",
            `The meeting ended. Summarize transcript segment ${index + 1} of ${chunks.length}, decisions, and open questions. Propose only follow-ups explicitly requested or agreed. Include no invented issue IDs or code changes. Nothing has been executed.`,
            summarySchema,
            chunk,
          ),
        );
      }
      if (notes.length === 1) return notes[0];
      return turn(
        id,
        "summary.merge",
        `Combine these ordered segment summaries into a single meeting summary. Preserve decisions and unresolved questions, and deduplicate action proposals. Later corrections supersede earlier statements.\n${JSON.stringify(notes)}`,
        summarySchema,
        [],
      );
    },
    analyze: async (id, question) =>
      (
        await turn(
          id,
          "analysis",
          `Perform this follow-up analysis using company sources and meeting history. Cite evidence and explain uncertainties. Do not propose or execute external writes. Question: ${question}`,
          z.object({ report: z.string().min(1).max(50000) }),
        )
      ).report,
  };
}

function recoverFormattedMessage<T>(result: MessageResult, schema: z.ZodType<T>) {
  // Eve's sequence identifies the turn, not individual events within that turn.
  const stepIndex = result.events.findLastIndex((event) => event.type === "step.started");
  const messageIndex = result.events.findLastIndex((event) => event.type === "message.completed");
  const boundaryIndex = result.events.findLastIndex(
    (event) =>
      event.type === "turn.completed" ||
      event.type === "turn.failed" ||
      event.type === "turn.cancelled" ||
      event.type === "turn.waiting",
  );
  const step = result.events[stepIndex];
  const message = result.events[messageIndex];
  const boundary = result.events[boundaryIndex];
  if (
    result.data !== undefined ||
    step?.type !== "step.started" ||
    message?.type !== "message.completed" ||
    boundary?.type !== "turn.failed" ||
    boundary.data.code !== "OUTPUT_SCHEMA_NOT_FULFILLED" ||
    boundary.data.terminal ||
    message.data.finishReason !== "stop" ||
    message.data.turnId !== boundary.data.turnId ||
    message.data.turnId !== step.data.turnId ||
    message.data.stepIndex !== step.data.stepIndex ||
    messageIndex <= stepIndex ||
    messageIndex >= boundaryIndex
  ) {
    return undefined;
  }
  try {
    return schema.safeParse(JSON.parse(message.data.message));
  } catch {
    return undefined;
  }
}

export function meetingContext(entries: TranscriptEntry[]): TranscriptEntry[] {
  const hasRecall = entries.some((entry) => entry.source === "recall");
  return entries.filter(
    (entry) =>
      !(hasRecall && entry.source === "voice") &&
      !(entry.source === "recall" && entry.speaker === "Meeting Agent"),
  );
}

export function transcriptChunks(
  entries: TranscriptEntry[],
  maxCharacters = 24000,
): TranscriptEntry[][] {
  const chunks: TranscriptEntry[][] = [[]];
  let size = 0;
  for (const entry of entries) {
    if (size + entry.text.length > maxCharacters && chunks.at(-1)!.length) {
      chunks.push([]);
      size = 0;
    }
    chunks.at(-1)!.push(entry);
    size += entry.text.length;
  }
  return chunks;
}
