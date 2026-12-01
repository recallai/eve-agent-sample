// Mic capture and speaker playback for /agent: 24 kHz PCM16 in and out, as the
// Voice Agent API expects. In Recall's bot browser the "mic" is the meeting
// audio, and whatever plays here is spoken into the call. The worklets in
// audio-worklets.ts are adapted from AssemblyAI's voice agent starter.

export class AudioIO {
  /** The agent's audio, for the tile's level ring. */
  readonly outputAnalyser: AnalyserNode;
  /** True while the agent's audio is coming out of the speaker. */
  isPlaying = false;

  private ctx: AudioContext;
  private stream: MediaStream;
  private playback: AudioWorkletNode;

  private constructor(ctx: AudioContext, stream: MediaStream, playback: AudioWorkletNode) {
    this.ctx = ctx;
    this.stream = stream;
    this.playback = playback;
    this.outputAnalyser = analyser(ctx);
    playback.connect(ctx.destination);
    playback.connect(this.outputAnalyser);
    playback.port.onmessage = (event: MessageEvent<string>) => {
      this.isPlaying = event.data === "playing";
    };
  }

  /** Starts the mic; `onChunk` gets base64 PCM16 ready for `input.audio`. */
  static async start(onChunk: (base64: string) => void): Promise<AudioIO> {
    const ctx = new AudioContext({ sampleRate: 24_000 });
    let stream: MediaStream | undefined;
    try {
      await ctx.resume();
      await ctx.audioWorklet.addModule("/js/client/audio-worklets.js");
      stream = await navigator.mediaDevices.getUserMedia({
        // Browser echo cancellation keeps the agent's own voice out of its input.
        // Leave noise suppression off; the Voice Agent's voice_focus does that.
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: false,
          autoGainControl: false,
        },
      });

      const io = new AudioIO(ctx, stream, new AudioWorkletNode(ctx, "playback"));
      const source = ctx.createMediaStreamSource(stream);
      const capture = new AudioWorkletNode(ctx, "capture");
      capture.port.onmessage = (event: MessageEvent<ArrayBuffer>) => onChunk(toBase64(event.data));
      // Keep the capture worklet in the rendering graph without sending the
      // meeting audio back into the call. An unconnected worklet may not run.
      const silent = ctx.createGain();
      silent.gain.value = 0;
      source.connect(capture).connect(silent).connect(ctx.destination);
      return io;
    } catch (error) {
      stream?.getTracks().forEach((track) => track.stop());
      await ctx.close();
      throw error;
    }
  }

  /** Queues a base64 PCM16 chunk from `reply.audio`. */
  play(base64: string): void {
    const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
    this.playback.port.postMessage(bytes.buffer, [bytes.buffer]);
  }

  /** Cuts off the agent, e.g. when someone talks over it. */
  stop(): void {
    this.playback.port.postMessage("stop");
    this.isPlaying = false;
  }

  close(): void {
    if (this.ctx.state === "closed") return;
    this.stop();
    this.stream.getTracks().forEach((track) => track.stop());
    void this.ctx.close();
  }
}

function analyser(ctx: AudioContext): AnalyserNode {
  const node = ctx.createAnalyser();
  node.fftSize = 256;
  node.smoothingTimeConstant = 0.75;
  return node;
}

function toBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}
