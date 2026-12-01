import { ServiceError, publicError } from "../errors.ts";
import { debugLog, errorDetails, errorLog } from "../debug.ts";
import { randomUUID } from "node:crypto";
import type { MeetingService } from "../service.ts";
import type { LiveStatus, PlaybackReport } from "../../shared/live.ts";
import type { LiveConnection, LiveEvent, LiveProvider } from "./provider.ts";
import { commentaryChunks, responseMode, spokenAnswer } from "./speech.ts";
import { isDirectedLeaveRequest } from "../meeting-commands.ts";
import { addressesAgent, addressingInstructions } from "../../shared/addressing.ts";

const SESSION_SWEEP_MS = 5_000;
const HEARTBEAT_TIMEOUT_MS = 30_000;
const MAX_SESSION_MS = 60 * 60 * 1_000;
const CONNECTION_WINDOW_MS = 60 * 60 * 1_000;
const MAX_CONNECTION_ATTEMPTS = 5;
const TRANSCRIPT_PAUSE_MS = 900;
const TRANSCRIPT_REQUEST_DELAY_MS = 1800;
const MAX_TRANSCRIPT_CHARACTERS = 12_000;
const DELEGATION_WINDOW_MS = 15_000;
const MAX_REMEMBERED_EVENTS = 2_000;

interface PendingQuestion {
  text: string;
  delegationId: string | null;
  addressed: boolean;
}

interface LiveSession {
  id: string;
  meetingId: string;
  connection?: LiveConnection;
  state: LiveStatus;
  lastHeartbeatAt: number;
  startedAt: number;
  transcriptBuffer: string;
  transcriptStartedAt: number;
  recentTranscript: { text: string; at: number }[];
  delegation: { id: string; at: number } | null;
  answer: string;
  transcriptTimer?: ReturnType<typeof setTimeout>;
  delegationTimer?: ReturnType<typeof setTimeout>;
  requestTimer?: ReturnType<typeof setTimeout>;
  pendingQuestion?: PendingQuestion;
  closing?: Promise<void>;
  seenEvents: Set<string>;
  answerPending: boolean;
  leaving: boolean;
  answerDelegationId: string | null;
  outputTranscriptLogged: boolean;
  requireAgentAddress: boolean;
  answerAddressed: boolean;
}

/** Owns one Live connection per meeting. All company work still goes through MeetingService. */
export class LiveSessions {
  private sessions = new Map<string, LiveSession>();
  private attempts = new Map<string, number[]>();
  private sweepTimer: ReturnType<typeof setInterval>;
  private stopped = false;
  private service: MeetingService;
  private provider: LiveProvider;

  constructor(service: MeetingService, provider: LiveProvider) {
    this.service = service;
    this.provider = provider;
    this.sweepTimer = setInterval(() => this.closeExpiredSessions(), SESSION_SWEEP_MS);
    this.sweepTimer.unref();
  }

  async create(meetingId: string, sdp: string) {
    const meeting = this.service.store.get(meetingId);
    if (this.stopped || !meeting || meeting.endedAt || meeting.expiresAt <= Date.now())
      throw new ServiceError("Meeting is not active", 409);
    const existing = this.sessions.get(meetingId);
    if (existing && existing.state.phase !== "closed")
      throw new ServiceError(
        "A voice page is already connected to this meeting. Close it before starting another.",
        409,
      );
    // Count failures too. Never retry billable session creation automatically.
    const attempts = (this.attempts.get(meetingId) ?? []).filter(
      (at) => at > Date.now() - CONNECTION_WINDOW_MS,
    );
    if (attempts.length >= MAX_CONNECTION_ATTEMPTS)
      throw new ServiceError(
        "Voice connection limit reached. Try again after the one-hour connection window.",
        429,
      );
    this.attempts.set(meetingId, [...attempts, Date.now()]);
    const session: LiveSession = {
      id: randomUUID(),
      meetingId,
      state: { phase: "listening", revision: 0, seconds: 0, finalized: false, message: "" },
      lastHeartbeatAt: Date.now(),
      startedAt: Date.now(),
      transcriptBuffer: "",
      transcriptStartedAt: 0,
      recentTranscript: [],
      delegation: null,
      answer: "",
      seenEvents: new Set(),
      answerPending: false,
      leaving: false,
      answerDelegationId: null,
      outputTranscriptLogged: false,
      requireAgentAddress: true,
      answerAddressed: false,
    };
    this.sessions.set(meetingId, session); // Reserve before the first await.
    debugLog("voice.connecting", { meetingId, voiceSessionId: session.id });
    try {
      session.connection = await this.provider.connect(
        sdp,
        (event) => this.handleEvent(session, event),
        { meetingId, voiceSessionId: session.id },
      );
      if (session.state.phase === "closed" || this.stopped) {
        await session.connection.close();
        throw new Error("Voice connection closed while starting");
      }
      debugLog("voice.connected", { meetingId, voiceSessionId: session.id });
      this.syncAddressing(session);
      void this.answerPendingQuestion(session);
      return { id: session.id, sdp: session.connection.sdp };
    } catch (error) {
      const failure =
        error instanceof ServiceError
          ? error
          : new ServiceError(
              "GPT-Live could not connect to OpenAI. Check OPENAI_API_KEY, access to gpt-live-1, and outbound HTTPS/WebSocket connectivity.",
            );
      errorLog("voice.connect_failed", {
        meetingId,
        voiceSessionId: session.id,
        ...errorDetails(error),
        message: failure.message,
      });
      await this.closeSession(session, failure.message);
      throw failure;
    }
  }

  private getOwnedSession(meetingId: string, id: string): LiveSession {
    const session = this.sessions.get(meetingId);
    if (!session || session.id !== id)
      throw new ServiceError(
        "This voice connection is no longer available. Reload the page to reconnect.",
        404,
      );
    return session;
  }

  status(meetingId: string, id: string): LiveStatus {
    const session = this.getOwnedSession(meetingId, id);
    session.lastHeartbeatAt = Date.now();
    this.syncAddressing(session);
    return { ...session.state };
  }

  playback(meetingId: string, id: string, revision: number) {
    const session = this.getOwnedSession(meetingId, id);
    this.syncAddressing(session);
    if (session.state.revision !== revision || session.state.phase !== "ready") return false;
    // Browser opens its local audio gate before acknowledging; no result is spoken before then.
    session.state.phase = "speaking";
    session.outputTranscriptLogged = false;
    for (const content of commentaryChunks(session.answer))
      session.connection!.send({
        type: "session.commentary.append",
        delegation_id: session.answerDelegationId,
        content,
      });
    session.answer = "";
    debugLog("voice.commentary_sent", { meetingId, voiceSessionId: id, revision });
    return true;
  }

  quiet(meetingId: string, id: string, revision: number, report?: PlaybackReport) {
    const session = this.getOwnedSession(meetingId, id);
    if (session.state.revision === revision && session.state.phase === "speaking") {
      session.state.phase = "listening";
      const details = {
        meetingId,
        voiceSessionId: id,
        revision,
        outputTranscriptReceived: session.outputTranscriptLogged,
        ...report,
      };
      if (report?.reason === "no_audio") errorLog("voice.playback_no_audio", details);
      else debugLog("voice.playback_stopped", details);
      void this.answerPendingQuestion(session);
    }
  }

  close(meetingId: string, id?: string) {
    const session = id ? this.getOwnedSession(meetingId, id) : this.sessions.get(meetingId);
    return session ? this.closeSession(session, "Voice session ended") : Promise.resolve();
  }

  async stop() {
    this.stopped = true;
    clearInterval(this.sweepTimer);
    await Promise.all(
      [...this.sessions.values()].map((session) => this.closeSession(session, "Server stopped")),
    );
  }

  private closeExpiredSessions() {
    for (const session of this.sessions.values()) {
      if (session.state.phase === "closed") continue;
      const meeting = this.service.store.get(session.meetingId);
      if (
        !meeting ||
        meeting.endedAt ||
        meeting.expiresAt <= Date.now() ||
        Date.now() - session.lastHeartbeatAt > HEARTBEAT_TIMEOUT_MS ||
        Date.now() - session.startedAt > MAX_SESSION_MS
      )
        void this.closeSession(session, "Voice session ended or page disconnected");
    }
  }

  private syncAddressing(session: LiveSession) {
    if (!session.connection || session.state.phase === "closed") return;
    const required = this.service.store.requiresAgentAddress(session.meetingId);
    if (required === session.requireAgentAddress) return;
    session.requireAgentAddress = required;
    // A new participant must not hear a pending, unaddressed one-on-one answer.
    if (
      required &&
      !session.answerAddressed &&
      ["working", "ready", "speaking"].includes(session.state.phase)
    ) {
      session.state.revision++;
      session.state.phase = "listening";
      session.answer = "";
    }
    try {
      session.connection.send({
        type: "session.instructions.append",
        delegation_id: null,
        content: addressingInstructions(required),
      });
      debugLog("voice.addressing_changed", {
        meetingId: session.meetingId,
        voiceSessionId: session.id,
        requireAgentAddress: required,
      });
    } catch {
      void this.closeSession(session, "Voice control connection lost");
    }
  }

  private closeSession(session: LiveSession, message: string): Promise<void> {
    if (session.closing) return session.closing;
    this.flushTranscript(session, false);
    session.state.phase = "closed";
    session.state.revision++;
    session.state.message = message;
    session.answer = "";
    clearTimeout(session.transcriptTimer);
    clearTimeout(session.delegationTimer);
    clearTimeout(session.requestTimer);
    session.pendingQuestion = undefined;
    session.recentTranscript = [];
    session.delegation = null;
    // Assign before invoking the transport: a close can synchronously emit session.closed.
    session.closing = Promise.resolve().then(async () => {
      try {
        await session.connection?.close();
      } catch (error) {
        errorLog("voice.close_failed", {
          meetingId: session.meetingId,
          voiceSessionId: session.id,
          ...errorDetails(error),
        });
      }
      if (!session.state.finalized) {
        session.state.message = session.connection
          ? `${message} OpenAI did not confirm final session usage.`
          : `${message} Voice setup did not complete; final session usage is unknown.`;
        errorLog("voice.finalization_unconfirmed", {
          meetingId: session.meetingId,
          voiceSessionId: session.id,
          connectionEstablished: Boolean(session.connection),
        });
      }
    });
    return session.closing;
  }

  private handleEvent(session: LiveSession, event: LiveEvent) {
    if (event.type === "transport.closed") {
      errorLog("voice.sideband_closed", {
        meetingId: session.meetingId,
        voiceSessionId: session.id,
        ...(Number.isInteger(event.closeCode) ? { closeCode: event.closeCode } : {}),
        closing: Boolean(session.closing),
      });
    }
    if (event.type === "transport.hangup_accepted") {
      debugLog("voice.hangup_accepted", {
        meetingId: session.meetingId,
        voiceSessionId: session.id,
      });
      return;
    }
    if (event.type === "session.usage.updated" || event.type === "session.closed") {
      const seconds = (event.usage as { seconds?: number } | undefined)?.seconds;
      if (typeof seconds === "number" && Number.isFinite(seconds)) session.state.seconds = seconds;
      if (event.type === "session.closed") {
        session.state.finalized = true;
        debugLog("voice.session_closed", {
          meetingId: session.meetingId,
          voiceSessionId: session.id,
          seconds: session.state.seconds,
          reason: [
            "close_requested",
            "expired",
            "content",
            "remote_hangup",
            "connection_lost",
          ].includes(String(event.reason))
            ? event.reason
            : "unknown",
        });
        void this.closeSession(session, "Voice session ended");
      }
      return;
    }
    if (session.state.phase === "closed" || session.leaving) return;
    if (event.type === "error" || event.type === "transport.closed") {
      errorLog("voice.transport_failed", {
        meetingId: session.meetingId,
        voiceSessionId: session.id,
        eventType: event.type,
        ...(Number.isInteger(event.closeCode) ? { closeCode: event.closeCode } : {}),
        ...errorDetails(event.error),
      });
      void this.closeSession(session, "Voice connection failed. Reload to retry.");
      return;
    }
    if (typeof event.event_id === "string") {
      if (session.seenEvents.has(event.event_id)) return;
      session.seenEvents.add(event.event_id);
      if (session.seenEvents.size > MAX_REMEMBERED_EVENTS)
        session.seenEvents.delete(session.seenEvents.values().next().value!);
    }
    if (event.type === "session.output_transcript.delta" && !session.outputTranscriptLogged) {
      session.outputTranscriptLogged = true;
      debugLog("voice.output_started", {
        meetingId: session.meetingId,
        voiceSessionId: session.id,
        revision: session.state.revision,
        phase: session.state.phase,
      });
    }
    if (event.type === "session.input_transcript.delta" && typeof event.delta === "string") {
      session.transcriptStartedAt ||= Date.now();
      session.transcriptBuffer = (session.transcriptBuffer + event.delta).slice(
        -MAX_TRANSCRIPT_CHARACTERS,
      );
      clearTimeout(session.transcriptTimer);
      session.transcriptTimer = setTimeout(
        () => this.flushTranscript(session),
        TRANSCRIPT_PAUSE_MS,
      );
    }
    if (event.type === "session.delegation.created") {
      const delegation = event.delegation as { id?: string; target?: string } | undefined;
      if (delegation?.target !== "client" || !delegation.id) return;
      const key = `delegation:${delegation.id}`;
      if (session.seenEvents.has(key)) return;
      session.seenEvents.add(key);
      if (session.seenEvents.size > MAX_REMEMBERED_EVENTS)
        session.seenEvents.delete(session.seenEvents.values().next().value!);
      // Delegation is only a suggestion; check the participant's transcript before answering.
      session.delegation = { id: delegation.id, at: Date.now() };
      debugLog("voice.delegation_received", {
        meetingId: session.meetingId,
        voiceSessionId: session.id,
        transcriptFragments: session.recentTranscript.length,
      });
      // Delegation and transcript events can arrive in either order. Allow late text to catch up.
      clearTimeout(session.delegationTimer);
      session.delegationTimer = setTimeout(() => {
        session.delegationTimer = undefined;
        void this.answerPendingQuestion(session);
      }, TRANSCRIPT_PAUSE_MS);
    }
  }

  private flushTranscript(session: LiveSession, answer = true) {
    clearTimeout(session.transcriptTimer);
    const text = session.transcriptBuffer.trim();
    session.transcriptBuffer = "";
    if (!text) return;
    const now = Date.now();
    this.service.store.append(session.meetingId, {
      id: `live:${randomUUID()}`,
      speaker: "Meeting audio",
      text,
      source: "voice",
      timestamp: session.transcriptStartedAt || now,
      createdAt: new Date(now).toISOString(),
    });
    session.transcriptStartedAt = 0;
    if (!answer) return;
    session.recentTranscript = session.recentTranscript.filter(
      (fragment) => now - fragment.at <= DELEGATION_WINDOW_MS,
    );
    session.recentTranscript.push({ text, at: now });
    // Bound retained context even when a speaker produces many short fragments.
    let characters = session.recentTranscript.reduce(
      (total, fragment) => total + fragment.text.length,
      0,
    );
    while (characters > MAX_TRANSCRIPT_CHARACTERS && session.recentTranscript.length > 1)
      characters -= session.recentTranscript.shift()!.text.length;
    debugLog("voice.transcript_received", {
      meetingId: session.meetingId,
      voiceSessionId: session.id,
      transcriptFragments: session.recentTranscript.length,
      hasDelegation: Boolean(session.delegation),
    });
    // A clear leave command must work even when GPT-Live never delegates it.
    const recent = session.recentTranscript.map((fragment) => fragment.text).join(" ");
    if (
      (isDirectedLeaveRequest(text) || isDirectedLeaveRequest(recent)) &&
      (!this.service.store.requiresAgentAddress(session.meetingId) ||
        addressesAgent(text) ||
        addressesAgent(recent))
    ) {
      void this.leaveFromTranscript(session);
      return;
    }
    void this.answerPendingQuestion(session);
    // Explicitly addressed requests can recover when the voice model stops
    // delegating. Allow time for more transcript fragments and normal delegation.
    clearTimeout(session.requestTimer);
    session.requestTimer = setTimeout(() => {
      session.requestTimer = undefined;
      void this.answerPendingQuestion(session, true);
    }, TRANSCRIPT_REQUEST_DELAY_MS);
  }

  private async leaveFromTranscript(session: LiveSession) {
    if (session.leaving || session.state.phase === "closed") return;
    session.leaving = true;
    session.state.revision++;
    session.state.phase = "working";
    session.answer = "";
    session.recentTranscript = [];
    session.delegation = null;
    session.pendingQuestion = undefined;
    clearTimeout(session.requestTimer);
    clearTimeout(session.delegationTimer);
    session.delegationTimer = undefined;
    debugLog("voice.leave_requested", {
      meetingId: session.meetingId,
      voiceSessionId: session.id,
    });
    try {
      await this.service.leave(session.meetingId);
      await this.closeSession(session, "Agent left the call");
    } catch (error) {
      session.state.message = publicError(error);
      session.state.phase = "listening";
      errorLog("voice.leave_failed", {
        meetingId: session.meetingId,
        voiceSessionId: session.id,
        ...errorDetails(error),
      });
    } finally {
      session.leaving = false;
    }
  }

  private async answerPendingQuestion(session: LiveSession, allowTranscript = false) {
    this.syncAddressing(session);
    if (
      session.delegationTimer ||
      session.transcriptBuffer ||
      !session.connection ||
      session.state.phase === "closed" ||
      session.leaving
    )
      return;
    const delegation =
      session.delegation && Date.now() - session.delegation.at <= DELEGATION_WINDOW_MS
        ? session.delegation
        : null;
    const fragments = session.recentTranscript.filter(
      (fragment) => Date.now() - fragment.at <= DELEGATION_WINDOW_MS,
    );
    const addressedAt = fragments.findLastIndex((fragment) => addressesAgent(fragment.text));
    if (fragments.length && (delegation || (allowTranscript && addressedAt >= 0))) {
      session.recentTranscript = [];
      session.delegation = null;
      if (session.requireAgentAddress && addressedAt < 0) {
        debugLog("voice.request_ignored", {
          meetingId: session.meetingId,
          voiceSessionId: session.id,
          reason: "not_addressed",
        });
      } else {
        // Keep the latest complete request while the previous one settles.
        // Its text must not expire with the short transcript matching window.
        session.pendingQuestion = {
          text: fragments
            .slice(Math.max(0, addressedAt))
            .map((fragment) => fragment.text)
            .join(" ")
            .slice(-MAX_TRANSCRIPT_CHARACTERS),
          delegationId: delegation?.id ?? null,
          addressed: addressedAt >= 0,
        };
        session.state.revision++;
        session.state.phase = "working";
        session.state.message = "";
        session.answerAddressed = addressedAt >= 0;
        session.answer = "";
        debugLog("voice.request_queued", {
          meetingId: session.meetingId,
          voiceSessionId: session.id,
          source: delegation ? "delegation" : "addressed_transcript",
          waitingForPrevious: session.answerPending,
        });
      }
    }
    const pending = session.pendingQuestion;
    if (!pending || session.answerPending) return;
    session.pendingQuestion = undefined;
    if (session.requireAgentAddress && !pending.addressed) {
      session.state.phase = "listening";
      return;
    }
    const question = pending.text;
    const revision = session.state.revision;
    session.answerPending = true;
    session.answerAddressed = pending.addressed;
    session.state.phase = "working";
    const current = () =>
      !this.stopped &&
      session.state.phase !== "closed" &&
      session.state.revision === revision &&
      (!this.service.store.requiresAgentAddress(session.meetingId) || pending.addressed);
    const mode = responseMode(question);
    const startedAt = Date.now();
    debugLog("voice.answer_requested", {
      meetingId: session.meetingId,
      voiceSessionId: session.id,
      mode,
    });
    try {
      const answer = await this.service.ask(
        session.meetingId,
        question,
        mode,
        randomUUID(),
        current,
      );
      if (this.service.store.get(session.meetingId)?.endedAt) {
        await this.closeSession(session, "Agent left the call");
        return;
      }
      if (!current()) {
        debugLog("voice.answer_superseded", {
          meetingId: session.meetingId,
          voiceSessionId: session.id,
        });
        return;
      }
      debugLog("voice.answer_ready", {
        meetingId: session.meetingId,
        voiceSessionId: session.id,
        mode,
        elapsedMs: Date.now() - startedAt,
      });
      session.state.message = "";
      if (mode === "chat") {
        session.connection!.send({
          type: "session.thinking.append",
          delegation_id: pending.delegationId,
          content: "The backend posted the answer in meeting chat. Remain silent.",
        });
        session.state.phase = "listening";
      } else {
        // Bound spoken output; long answers remain in the organizer transcript.
        session.answer = spokenAnswer(answer.text);
        session.answerDelegationId = pending.delegationId;
        session.state.phase = "ready";
      }
    } catch (error) {
      errorLog("voice.answer_failed", {
        meetingId: session.meetingId,
        voiceSessionId: session.id,
        elapsedMs: Date.now() - startedAt,
        ...errorDetails(error),
        message: publicError(error),
      });
      if (!current()) return;
      session.state.message = publicError(error);
      if (mode === "chat") {
        session.state.phase = "listening";
      } else {
        session.answer = session.state.message;
        session.answerDelegationId = pending.delegationId;
        session.state.phase = "ready";
      }
    } finally {
      session.answerPending = false;
      void this.answerPendingQuestion(session);
    }
  }
}
