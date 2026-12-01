import { LivePlayback } from "./live/playback.ts";
import { Tile } from "./tile.ts";
import { renderVisual } from "./media.ts";
import type { LiveStatus, PlaybackReport } from "../shared/live.ts";

const VOICE_POLL_MS = 350;
const MEDIA_POLL_MS = 1_000;
const REQUEST_TIMEOUT_MS = 35_000;
const ICE_TIMEOUT_MS = 10_000;
const MAX_CAPTION_CHARACTERS = 1_500;

const params = new URLSearchParams(location.search);
const meetingId = encodeURIComponent(params.get("session") ?? "");
const headers = { "x-agent-token": params.get("token") ?? "", "Content-Type": "application/json" };
history.replaceState(null, "", "/agent");
const tile = new Tile();
const voicePath = `/api/sessions/${meetingId}/live`;
let connectionId = "";
let ended = false;
let peer: RTCPeerConnection | undefined;
let channel: RTCDataChannel | undefined;
let microphone: MediaStream | undefined;
let context: AudioContext | undefined;
let playback: LivePlayback | undefined;
let caption = "";
let pollTimer = 0;

class MeetingRequestError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

async function api<T>(path: string, body?: unknown): Promise<T> {
  const response = await fetch(path, {
    method: body === undefined ? "GET" : "POST",
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    throw new MeetingRequestError(
      data?.error ?? `Meeting service request failed (${response.status})`,
      response.status,
    );
  }
  return response.status === 204 ? (undefined as T) : ((await response.json()) as T);
}

async function quiet(reason: PlaybackReport["reason"]) {
  const revision = playback?.revision ?? -1;
  const report = playback?.report(reason);
  playback?.mute();
  if (reason === "no_audio" && report && peer) {
    report.peerState = peer.connectionState;
    // Cumulative inbound counters only; never send SDP, addresses, or audio.
    let timer = 0;
    try {
      const stats = await Promise.race([
        peer.getStats(),
        new Promise<undefined>((resolve) => {
          timer = window.setTimeout(resolve, 300);
        }),
      ]);
      stats?.forEach((entry) => {
        if (entry.type !== "inbound-rtp" || entry.kind !== "audio") return;
        for (const [field, value] of [
          ["audioPacketsReceived", entry.packetsReceived],
          ["audioBytesReceived", entry.bytesReceived],
          ["audioEnergyReceived", entry.totalAudioEnergy],
        ] as const) {
          if (typeof value === "number" && Number.isFinite(value) && value >= 0)
            report[field] = value;
        }
      });
    } catch {
      // Diagnostics must not prevent the playback acknowledgement.
    } finally {
      clearTimeout(timer);
    }
  }
  if (connectionId && revision >= 0)
    await api(`${voicePath}/${connectionId}/playback`, { revision, finished: true, report });
  if (reason === "no_audio")
    tile.caption(
      "The answer is ready, but no voice audio played. Check the meeting service terminal.",
      { error: true },
    );
}

async function close(message = "Voice session ended") {
  if (ended) return;
  ended = true;
  clearTimeout(pollTimer);
  playback?.mute();
  microphone?.getTracks().forEach((track) => track.stop());
  // The primary channel can still close the session if the HTTP control path is lost.
  if (channel?.readyState === "open") {
    try {
      channel.send(JSON.stringify({ type: "session.close" }));
    } catch {
      /* Server close remains available. */
    }
  }
  try {
    if (connectionId) {
      const state = await api<LiveStatus>(`${voicePath}/${connectionId}/close`, {});
      if (!state.finalized && !message.includes("OpenAI did not confirm final session usage."))
        message += " OpenAI did not confirm final session usage.";
    }
  } catch {
    message += " The meeting service could not confirm OpenAI session shutdown.";
  } finally {
    playback?.close();
    channel?.close();
    peer?.close();
    await context?.close();
    document.querySelector<HTMLButtonElement>("#startVoice")!.hidden = true;
    document.querySelector<HTMLButtonElement>("#stopVoice")!.hidden = true;
    tile.fail("ended", message);
  }
}

function monitorAudio() {
  if (ended) return;
  const reason = playback?.stopReason();
  if (reason) void quiet(reason).catch(() => close("Playback control lost"));
  requestAnimationFrame(monitorAudio);
}

function receive(event: { type?: string; delta?: string }) {
  if (ended) return;
  // Server revisions supersede playback only after a request is validated.
  // A late delegation alone must not mute an answer already being delivered.
  if (
    event.type === "session.output_transcript.delta" &&
    (playback?.revision ?? -1) >= 0 &&
    typeof event.delta === "string"
  ) {
    caption = (caption + event.delta).slice(-MAX_CAPTION_CHARACTERS);
    tile.caption(caption);
  }
  if (event.type === "session.closed" || event.type === "error")
    void close("Voice connection ended");
}

async function pollVoice() {
  if (ended) return;
  try {
    const state = await api<LiveStatus>(`${voicePath}/${connectionId}`);
    if (ended) return;
    if (state.phase === "closed") {
      await close(state.message);
      return;
    }
    tile.working(state.phase === "working" ? "Asking Eve" : null);
    if (state.message) tile.caption(state.message, { error: true });
    if (
      (state.phase !== "ready" && state.phase !== "speaking") ||
      (playback && playback.revision !== state.revision)
    )
      playback?.mute();
    if (state.phase === "ready" && playback?.revision !== state.revision) {
      caption = "";
      playback?.open(state.revision);
      // The server sends commentary only after this acknowledgement.
      try {
        await api(`${voicePath}/${connectionId}/playback`, { revision: state.revision });
      } catch (error) {
        // A newer request can replace this answer between the poll and acknowledgement.
        if (!(error instanceof MeetingRequestError) || error.status !== 409) throw error;
        playback?.mute();
      }
    }
    pollTimer = window.setTimeout(() => void pollVoice(), VOICE_POLL_MS);
  } catch {
    await close("Voice control connection lost");
  }
}

async function waitForIceCandidates(connection: RTCPeerConnection): Promise<void> {
  if (connection.iceGatheringState !== "complete")
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        connection.removeEventListener("icegatheringstatechange", changed);
        reject(new Error("ICE gathering timed out"));
      }, ICE_TIMEOUT_MS);
      function changed() {
        if (connection.iceGatheringState === "complete") {
          clearTimeout(timer);
          connection.removeEventListener("icegatheringstatechange", changed);
          resolve();
        }
      }
      connection.addEventListener("icegatheringstatechange", changed);
      changed();
    });
}

async function connect() {
  if (ended) return;
  context = new AudioContext();
  await context.resume();
  microphone = await navigator.mediaDevices.getUserMedia({ audio: true });
  if (ended) {
    microphone.getTracks().forEach((track) => track.stop());
    return;
  }
  peer = new RTCPeerConnection();
  playback = new LivePlayback(context, (message) => void close(message));
  const output = playback;
  peer.ontrack = (event) => output.attach(event.track);
  tile.audio = playback;
  for (const track of microphone.getTracks()) peer.addTrack(track, microphone);
  channel = peer.createDataChannel("oai-events");
  channel.onmessage = (event: MessageEvent<string>) => {
    try {
      receive(JSON.parse(event.data));
    } catch {
      void close("Invalid voice event");
    }
  };
  channel.onclose = () => {
    if (!ended) void close("Voice connection lost");
  };
  peer.onconnectionstatechange = () => {
    if (peer?.connectionState === "failed" || peer?.connectionState === "disconnected")
      void close("Voice connection lost");
  };
  await peer.setLocalDescription(await peer.createOffer());
  const connection = peer;
  await waitForIceCandidates(connection);
  if (ended) return;
  const created = await api<{ id: string; sdp: string }>(voicePath, {
    sdp: connection.localDescription!.sdp,
  });
  connectionId = created.id;
  if (ended) {
    await api(`${voicePath}/${connectionId}/close`, {});
    return;
  }
  await connection.setRemoteDescription({ type: "answer", sdp: created.sdp });
  tile.ready();
  monitorAudio();
  void pollVoice();
  if (params.get("preview") === "1") {
    const button = document.querySelector<HTMLButtonElement>("#stopVoice")!;
    button.hidden = false;
    button.onclick = () => void close();
  }
}

async function start() {
  const config = await api<{ voiceEnabled: boolean }>(`/api/live/config?session=${meetingId}`);
  const visual = document.querySelector<HTMLElement>("#visual")!;
  let lastVisual = "";
  const pollMedia = async () => {
    if (ended) return;
    try {
      const state = await api<{ visual: Parameters<typeof renderVisual>[1]; ended: boolean }>(
        `/api/sessions/${meetingId}/media`,
      );
      if (ended) return;
      if (state.ended) {
        await close();
        return;
      }
      const serialized = JSON.stringify(state.visual);
      if (serialized !== lastVisual) {
        lastVisual = serialized;
        renderVisual(visual, state.visual);
        document.querySelector<HTMLElement>("#stage")!.hidden = Boolean(state.visual);
      }
      window.setTimeout(() => void pollMedia(), MEDIA_POLL_MS);
    } catch {
      await close("Media connection lost");
    }
  };
  void pollMedia();
  if (params.get("surface") === "screenshare" || !config.voiceEnabled) {
    tile.ready();
    tile.caption("Ask @agent in meeting chat");
    return;
  }
  if (params.get("preview") === "1") {
    const button = document.querySelector<HTMLButtonElement>("#startVoice")!;
    button.hidden = false;
    button.onclick = () => {
      button.hidden = true;
      void connect().catch(failed);
    };
  } else await connect();
}

function failed(error: unknown) {
  const message =
    error instanceof DOMException && error.name === "NotAllowedError"
      ? "Microphone permission was denied. Allow microphone access and reload the preview."
      : error instanceof Error
        ? error.message
        : "GPT-Live could not connect. Check the meeting service terminal.";
  void close(message);
}

window.addEventListener("pagehide", () => {
  playback?.close();
  microphone?.getTracks().forEach((track) => track.stop());
  if (channel?.readyState === "open") channel.send(JSON.stringify({ type: "session.close" }));
  if (connectionId)
    void fetch(`${voicePath}/${connectionId}/close`, {
      method: "POST",
      headers,
      body: "{}",
      keepalive: true,
    }).catch(() => {});
  ended = true;
});
start().catch(failed);
