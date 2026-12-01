import type { LevelSource } from "../tile.ts";
import type { PlaybackReport } from "../../shared/live.ts";

const SILENCE_THRESHOLD = 0.006;
const END_OF_SPEECH_MS = 1_800;
const FIRST_AUDIO_TIMEOUT_MS = 12_000;
const MAX_PLAYBACK_MS = 45_000;

/** Local audio gate. Opening it requires an answer revision accepted by the server. */
export class LivePlayback implements LevelSource {
  readonly outputAnalyser: AnalyserNode;
  revision = -1;
  isPlaying = false;

  private context: AudioContext;
  private audio = new Audio();
  private source?: MediaStreamAudioSourceNode;
  private track?: MediaStreamTrack;
  private closed = false;
  private onError: (message: string) => void;
  private samples: Float32Array<ArrayBuffer>;
  private openedAt = 0;
  private lastSpeechAt = 0;
  private heardSpeech = false;

  constructor(context: AudioContext, onError: (message: string) => void) {
    this.context = context;
    this.onError = onError;
    this.audio.autoplay = true;
    this.audio.muted = true;
    this.outputAnalyser = context.createAnalyser();
    this.outputAnalyser.fftSize = 256;
    this.samples = new Float32Array(this.outputAnalyser.fftSize);
    // The native media player renders WebRTC audio. Web Audio only measures it;
    // its silent output keeps the analyser active without playing a second copy.
    const silentOutput = context.createGain();
    silentOutput.gain.value = 0;
    this.outputAnalyser.connect(silentOutput);
    silentOutput.connect(context.destination);
  }

  attach(track: MediaStreamTrack): void {
    if (this.closed || track.kind !== "audio") return;
    this.source?.disconnect();
    this.track = track;
    const stream = new MediaStream([track]);
    this.audio.srcObject = stream;
    this.source = this.context.createMediaStreamSource(stream);
    this.source.connect(this.outputAnalyser);
    this.play();
  }

  open(revision: number): void {
    if (this.closed) return;
    this.revision = revision;
    this.openedAt = performance.now();
    this.heardSpeech = false;
    this.audio.muted = false;
    this.play();
  }

  mute(): void {
    this.audio.muted = true;
    this.isPlaying = false;
    this.revision = -1;
  }

  private play(): void {
    // Do not await incoming media before requesting speech from the server.
    void this.audio.play().catch((error: unknown) => {
      if (this.closed) return;
      this.mute();
      this.onError(
        error instanceof DOMException && error.name === "NotAllowedError"
          ? "The browser blocked voice playback. Check autoplay permissions in Output Media or the preview browser."
          : "The browser could not play GPT-Live's audio stream. Check Output Media devtools.",
      );
    });
  }

  close(): void {
    this.closed = true;
    this.mute();
    this.audio.pause();
    this.audio.srcObject = null;
    this.source?.disconnect();
  }

  /** GPT-Live has no reply.done event; silence and time limits bound each playback window. */
  stopReason(): PlaybackReport["reason"] | null {
    if (this.revision < 0) return null;
    this.outputAnalyser.getFloatTimeDomainData(this.samples);
    const meanSquare =
      this.samples.reduce((sum, sample) => sum + sample * sample, 0) / this.samples.length;
    this.isPlaying = !this.audio.paused && Math.sqrt(meanSquare) > SILENCE_THRESHOLD;

    const now = performance.now();
    if (this.isPlaying) {
      this.heardSpeech = true;
      this.lastSpeechAt = now;
    }

    const speechEnded = this.heardSpeech && now - this.lastSpeechAt > END_OF_SPEECH_MS;
    const neverStarted = !this.heardSpeech && now - this.openedAt > FIRST_AUDIO_TIMEOUT_MS;
    const exceededLimit = now - this.openedAt > MAX_PLAYBACK_MS;
    if (neverStarted) return "no_audio";
    if (speechEnded) return "silence";
    return exceededLimit ? "time_limit" : null;
  }

  report(reason: PlaybackReport["reason"]): PlaybackReport {
    return {
      reason,
      heardAudio: this.heardSpeech,
      contextState: this.context.state,
      audioPaused: this.audio.paused,
      audioTrackState: this.track?.readyState ?? "missing",
      audioTrackMuted: this.track?.muted,
    };
  }
}
