import type { AgentConfig } from "../shared/types.ts";
import { AudioIO } from "./audio.ts";
import { Tile } from "./tile.ts";
import { renderVisual } from "./media.ts";
import { addressesAgent, addressingInstructions } from "../shared/addressing.ts";

// The Voice Agent API speaks every reply. When the agent isn't being addressed
// the system prompt has it say SKIP, so each reply's audio is held until its
// first words arrive (they land with the first audio chunk), then either
// played or dropped.

type Verdict = "pending" | "skip" | "play";

function judgeReply(text: string): Verdict {
  const words = text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, "")
    .trim();
  if (!words) return "pending";
  if (words === "skip" || words.startsWith("skip ")) return "skip";
  // A partial first word like "sk" might still become "skip".
  if (!/\s/.test(words) && "skip".startsWith(words)) return "pending";
  return "play";
}

/** Most transcript deltas carry their own trailing space, but the greeting's don't. */
function appendWord(text: string, word: string): string {
  return text && !/\s$/.test(text) && !/^\s/.test(word) ? `${text} ${word}` : text + word;
}

/** One per reply. Also times the caption: see spokenText(). */
class ReplyGate {
  verdict: Verdict = "pending";
  text = "";
  private held: string[] = [];
  private words: { text: string; startMs: number }[] = [];
  private audioStartedAt: number | null = null;

  /**
   * Call with the reply's words. `startMs` is where the word falls in this
   * reply's audio. Returns held audio to play once the verdict is "play".
   */
  addText(delta: string, startMs = 0): string[] {
    this.text = appendWord(this.text, delta);
    this.words.push({ text: delta, startMs });
    if (this.verdict !== "pending") return [];
    this.verdict = judgeReply(this.text);
    const held = this.verdict === "play" ? this.held : [];
    if (this.verdict !== "pending") this.held = [];
    return held;
  }

  addAudio(chunk: string): boolean {
    if (this.verdict === "pending") this.held.push(chunk);
    return this.verdict === "play";
  }

  /** Call as this reply's audio starts playing. */
  playing(): void {
    this.audioStartedAt ??= performance.now();
  }

  /**
   * The words spoken so far. They all arrive before the audio plays, so the
   * caption reveals each one when its audio does.
   */
  spokenText(): string {
    if (this.audioStartedAt === null) return "";
    const elapsed = performance.now() - this.audioStartedAt;
    return this.words
      .filter((word) => word.startMs <= elapsed)
      .reduce((text, word) => appendWord(text, word.text), "");
  }
}

// Server -> client events this page handles.
type ServerEvent =
  | { type: "session.ready" | "session.updated"; session_id?: string; config?: unknown }
  | { type: "session.ended" }
  | { type: "session.error"; code?: string; message?: string }
  | { type: "input.speech.started" | "input.speech.stopped" }
  | { type: "transcript.user"; text: string; item_id?: string }
  | { type: "reply.started"; reply_id?: string; item_id?: string }
  | { type: "reply.audio"; data: string }
  | { type: "reply.done"; reply_id?: string; status: "completed" | "interrupted" }
  | { type: "transcript.agent.delta"; reply_id?: string; delta: string; start_ms?: number }
  | { type: "transcript.agent"; reply_id?: string; text: string }
  | { type: "tool.call"; call_id: string; name: string; arguments: Record<string, unknown> };

// The bot opens /agent?session=…&token=…; every call back to the server
// carries the token (see src/server/routes/auth.ts).
const params = new URLSearchParams(location.search);
const sessionId = params.get("session") ?? "";
const authHeaders = { "x-agent-token": params.get("token") ?? "" };
history.replaceState(null, "", "/agent");
const tile = new Tile();
let gate = new ReplyGate();

let ws: WebSocket;
let audio: AudioIO | undefined;
let config: AgentConfig;
let ended = false;
let replyId = "";
let endTimer: ReturnType<typeof setTimeout> | undefined;

// Interactive tool results may only be sent while reply.done is the latest
// reply event: earlier cuts off the agent's "let me check", later lands in a
// new turn. Hold-mode results go straight back.
let lastReplyEvent = "";
let pendingToolResults: { call_id: string; result: string; is_error: boolean }[] = [];
let userRequest = "";
let requestAddressed = false;

function mayRespond(): boolean {
  return !config.requireAgentAddress || requestAddressed;
}

async function api<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method: body ? "POST" : "GET",
    headers: body ? { ...authHeaders, "content-type": "application/json" } : authHeaders,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = res.status === 204 ? {} : await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? `${path} failed (${res.status})`);
  return data as T;
}

function send(event: Record<string, unknown>): boolean {
  if (ws?.readyState !== WebSocket.OPEN) return false;
  ws.send(JSON.stringify(event));
  return true;
}

function play(chunk: string): void {
  if (!mayRespond()) return;
  gate.playing();
  audio?.play(chunk);
}

function sessionUpdate() {
  return {
    type: "session.update",
    session: {
      system_prompt: `${config.systemPrompt}\n${addressingInstructions(config.requireAgentAddress)}`,
      greeting: config.greeting,
      input: {
        format: { encoding: "audio/pcm" },
        language_codes: ["en"],
        // Meeting audio is often several remote voices mixed together; the far-field
        // model locks onto the active speaker. Raise the threshold toward 1.0 if
        // background chatter still triggers replies.
        voice_focus: "far-field",
        voice_focus_threshold: 0.85,
        // What the call is about, so names and jargon transcribe correctly (Universal 3.5 Pro).
        transcription_prompt: config.transcriptionPrompt,
      },
      output: { voice: config.voice, format: { encoding: "audio/pcm" } },
      tools: config.tools,
    },
  };
}

async function onToolCall(
  callId: string,
  name: string,
  args: Record<string, unknown>,
): Promise<void> {
  const label = config.toolLabels[name];
  tile.working(label?.text ?? "Working on it", label?.arg ? String(args[label.arg] ?? "") : "");
  let result: unknown;
  let error: string | undefined;
  try {
    result = mayRespond()
      ? await api(`/api/sessions/${sessionId}/tools/${name}`, { ...args, utterance: userRequest })
      : { text: "SKIP", instruction: "Not addressed to agent. Remain silent; reply SKIP." };
  } catch (err) {
    error = (err as Error).message;
    result = { error };
    console.error(`${name} failed:`, error);
    tile.working(null);
    tile.caption(error, { error: true });
  }
  const toolResult = { call_id: callId, result: JSON.stringify(result), is_error: Boolean(error) };
  const hold = config.tools.find((tool) => tool.name === name)?.execution_mode === "hold";
  if (hold) {
    send({ type: "tool.result", ...toolResult });
  } else {
    pendingToolResults.push(toolResult);
    flushToolResults();
  }
}

function flushToolResults(): void {
  if (lastReplyEvent !== "reply.done") return;
  pendingToolResults.forEach((result) => send({ type: "tool.result", ...result }));
  pendingToolResults = [];
}

function onEvent(event: ServerEvent): void {
  if (ended && event.type !== "session.ended") return;
  switch (event.type) {
    case "transcript.user":
      userRequest = event.text;
      requestAddressed = addressesAgent(event.text);
      void api(`/api/sessions/${sessionId}/transcript`, {
        id: event.item_id ?? crypto.randomUUID(),
        text: event.text,
        source: "voice",
      }).catch((error) => tile.caption(error.message || "Transcript sync failed", { error: true }));
      break;
    case "session.ready":
      tile.ready();
      break;
    case "input.speech.started":
      userRequest = "";
      requestAddressed = false;
      audio?.stop();
      lastReplyEvent = event.type;
      tile.speechStarted();
      break;
    case "input.speech.stopped":
      tile.speechStopped();
      break;
    case "reply.started":
      lastReplyEvent = event.type;
      replyId = event.reply_id ?? "";
      gate = new ReplyGate();
      break;
    case "transcript.agent.delta": {
      if (!mayRespond()) break;
      if (event.reply_id && event.reply_id !== replyId) break;
      // The first words decide whether this reply is played or dropped (SKIP).
      const wasPending = gate.verdict === "pending";
      gate.addText(event.delta, event.start_ms).forEach(play);
      if (gate.verdict === "play" && wasPending) {
        const reply = gate;
        tile.liveCaption(() => reply.spokenText());
        tile.working(null);
      } else if (wasPending && gate.verdict === "skip") {
        tile.skipped();
      }
      break;
    }
    case "reply.audio":
      if (!mayRespond()) break;
      if (gate.addAudio(event.data)) play(event.data);
      break;
    case "transcript.agent":
      if (!mayRespond()) break;
      // The final text can arrive even when no word deltas did.
      if ((!event.reply_id || event.reply_id === replyId) && !gate.text && event.text) {
        gate.addText(event.text).forEach(play);
        if (gate.verdict === "skip") tile.skipped();
        else if (gate.verdict === "play") tile.caption(event.text.trim());
      }
      break;
    case "reply.done":
      lastReplyEvent = event.type;
      tile.decided();
      if (event.status === "interrupted") {
        // Someone spoke over the agent; results for that turn are stale.
        audio?.stop();
        pendingToolResults = [];
        tile.working(null);
      } else {
        flushToolResults();
      }
      break;
    case "tool.call":
      void onToolCall(event.call_id, event.name, event.arguments);
      break;
    case "session.error":
      tile.fail("error", "Something went wrong");
      tile.caption(event.message ?? event.code ?? "session error", { error: true });
      break;
    case "session.ended":
      cleanup();
      break;
  }
}

/** Request provider shutdown and release local audio immediately. */
function endSession(): void {
  if (ended) return;
  ended = true;
  audio?.close();
  document.querySelector<HTMLButtonElement>("#startVoice")!.hidden = true;
  if (ws?.readyState === WebSocket.OPEN) {
    send({ type: "session.end" });
    // Release the socket even if the provider never acknowledges the end event.
    endTimer = setTimeout(cleanup, 3000);
  } else cleanup();
}

function cleanup(): void {
  ended = true;
  clearTimeout(endTimer);
  ws?.close();
  audio?.close();
  tile.fail("ended", "Call ended");
}

async function start(): Promise<void> {
  config = await api<AgentConfig>(`/api/agent-config?session=${encodeURIComponent(sessionId)}`);
  const visual = document.querySelector<HTMLElement>("#visual")!;
  let lastVisual = "";
  const poll = async () => {
    if (ended) return;
    try {
      const state = await api<{
        visual: Parameters<typeof renderVisual>[1];
        ended: boolean;
        requireAgentAddress: boolean;
      }>(`/api/sessions/${sessionId}/media`);
      if (ended) return;
      if (state.requireAgentAddress !== config.requireAgentAddress) {
        config.requireAgentAddress = state.requireAgentAddress;
        if (!mayRespond()) audio?.stop();
        send({
          type: "session.update",
          session: {
            system_prompt: `${config.systemPrompt}\n${addressingInstructions(config.requireAgentAddress)}`,
          },
        });
      }
      const serialized = JSON.stringify(state.visual);
      if (serialized !== lastVisual) {
        lastVisual = serialized;
        renderVisual(visual, state.visual);
        document.querySelector<HTMLElement>("#stage")!.hidden = Boolean(state.visual);
      }
      if (state.ended) {
        endSession();
        return;
      }
      window.setTimeout(() => {
        void poll();
      }, 1000);
    } catch {
      endSession();
      tile.caption("Media connection lost. Reload the page to reconnect.", { error: true });
    }
  };
  void poll();
  if (params.get("surface") === "screenshare" || !config.voiceEnabled) {
    tile.ready();
    tile.caption("Ask @agent in meeting chat");
    return;
  }
  if (params.get("preview") === "1") {
    const button = document.querySelector<HTMLButtonElement>("#startVoice")!;
    button.hidden = false;
    await new Promise<void>((resolve) =>
      button.addEventListener(
        "click",
        () => {
          button.hidden = true;
          resolve();
        },
        { once: true },
      ),
    );
  }
  if (ended) return;
  const { token } = await api<{ token: string }>(
    `/api/voice-token?session=${encodeURIComponent(sessionId)}`,
  );
  if (ended) return;

  // In Recall's bot browser, the "microphone" is the meeting audio.
  let ready = false;
  audio = await AudioIO.start((chunk) => {
    if (ready && !ended) send({ type: "input.audio", audio: chunk });
  });
  if (ended) {
    audio.close();
    return;
  }
  tile.audio = audio;

  ws = new WebSocket(`wss://agents.assemblyai.com/v1/ws?token=${encodeURIComponent(token)}`);
  ws.addEventListener("open", () => send(sessionUpdate()));
  ws.addEventListener("message", (message: MessageEvent<string>) => {
    try {
      const event = JSON.parse(message.data) as ServerEvent;
      if (event.type === "session.ready") ready = true;
      onEvent(event);
    } catch {
      endSession();
      tile.caption("AssemblyAI sent an invalid voice event. Reload to reconnect.", { error: true });
    }
  });
  ws.addEventListener("close", () => {
    if (ended) return;
    ended = true;
    audio?.close();
    tile.fail("error", "Disconnected");
  });
}

window.addEventListener("pagehide", endSession);
start().catch((err: unknown) => {
  endSession();
  const micBlocked = err instanceof DOMException && err.name === "NotAllowedError";
  const message = micBlocked
    ? "Allow microphone access and reload the preview."
    : err instanceof Error
      ? err.message
      : "Check the meeting service terminal.";
  tile.fail("error", "Failed to start", message);
});
