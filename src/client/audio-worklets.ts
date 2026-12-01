// AudioWorklets for /agent, adapted from AssemblyAI's voice agent starter:
// https://github.com/AssemblyAI/voice-agent-starter-js (deployment/browser/server.mjs)
//
// The Voice Agent API sends and receives 24 kHz PCM16. Both worklets resample,
// since a browser may run the AudioContext at a different rate than requested.
// Scratch buffers are reused: allocating on the audio thread causes glitches.

// TypeScript's DOM lib doesn't describe the worklet scope, so declare what we use.
declare const sampleRate: number;
declare abstract class AudioWorkletProcessor {
  readonly port: MessagePort;
  abstract process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean;
}
declare function registerProcessor(name: string, processor: new () => AudioWorkletProcessor): void;

const WIRE_RATE = 24_000;

/** Meeting audio -> 24 kHz PCM16 chunks, posted to the main thread. */
class CaptureProcessor extends AudioWorkletProcessor {
  private ratio = sampleRate / WIRE_RATE;
  private pos = 0;
  private prev = 0;
  private src: Float32Array | null = null;
  private out: Float32Array | null = null;

  private toPcm(samples: Float32Array, length: number): Int16Array {
    const pcm = new Int16Array(length);
    for (let i = 0; i < length; i++) {
      const s = Math.max(-1, Math.min(1, samples[i]!));
      pcm[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    return pcm;
  }

  process(inputs: Float32Array[][]): boolean {
    const channel = inputs[0]?.[0];
    if (!channel) return true;
    if (this.ratio === 1) {
      const pcm = this.toPcm(channel, channel.length);
      this.port.postMessage(pcm.buffer, [pcm.buffer]);
      return true;
    }
    // Linear-interpolation resampling, carrying the last sample across blocks.
    const n = channel.length;
    if (!this.src || this.src.length < n + 1) {
      this.src = new Float32Array(n + 1);
      this.out = new Float32Array(Math.ceil((n + 1) / this.ratio) + 2);
    }
    const src = this.src;
    const out = this.out!;
    src[0] = this.prev;
    src.set(channel, 1);
    let outLength = 0;
    let pos = this.pos;
    while (pos < n) {
      const i = Math.floor(pos);
      out[outLength++] = src[i]! + (src[i + 1]! - src[i]!) * (pos - i);
      pos += this.ratio;
    }
    this.pos = pos - n;
    this.prev = channel[n - 1]!;
    if (outLength) {
      const pcm = this.toPcm(out, outLength);
      this.port.postMessage(pcm.buffer, [pcm.buffer]);
    }
    return true;
  }
}

/**
 * Agent audio: 24 kHz PCM16 chunks in, played from a ring buffer. A ring
 * buffer rather than one AudioBufferSource per chunk, which drifts and clicks
 * under jitter. Post "stop" to empty it when someone talks over the agent.
 * Posts "playing" / "idle" back so the page knows when the agent is audible.
 */
class PlaybackProcessor extends AudioWorkletProcessor {
  private ring = new Float32Array(sampleRate * 30);
  private writePos = 0;
  private readPos = 0;
  private available = 0;
  private step = WIRE_RATE / sampleRate;
  private rsPos = 0;
  private rsPrev = 0;
  // After a gap the speaker sits at zero, so interpolating from the pre-gap
  // sample would click. Reset instead.
  private drained = true;

  constructor() {
    super();
    this.port.onmessage = (event: MessageEvent<ArrayBuffer | "stop">) => {
      if (event.data === "stop") {
        this.writePos = this.readPos = this.available = 0;
        this.rsPos = this.rsPrev = 0;
        return;
      }
      const int16 = new Int16Array(event.data);
      if (!int16.length) return;
      if (this.drained) {
        this.rsPrev = 0;
        this.rsPos = 0;
        this.drained = false;
        this.port.postMessage("playing");
      }
      if (this.step === 1) {
        for (let i = 0; i < int16.length; i++) this.push(int16[i]! / 32768);
        return;
      }
      const n = int16.length;
      let pos = this.rsPos;
      while (pos < n) {
        const i = Math.floor(pos);
        const a = i === 0 ? this.rsPrev : int16[i - 1]! / 32768;
        const b = int16[i]! / 32768;
        this.push(a + (b - a) * (pos - i));
        pos += this.step;
      }
      this.rsPos = pos - n;
      this.rsPrev = int16[n - 1]! / 32768;
    };
  }

  private push(value: number): void {
    if (this.available < this.ring.length) {
      this.ring[this.writePos] = value;
      this.writePos = (this.writePos + 1) % this.ring.length;
      this.available++;
    }
  }

  process(_inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    const output = outputs[0]!;
    const out = output[0]!;
    for (let i = 0; i < out.length; i++) {
      if (this.available > 0) {
        out[i] = this.ring[this.readPos]!;
        this.readPos = (this.readPos + 1) % this.ring.length;
        this.available--;
      } else {
        out[i] = 0;
        if (!this.drained) {
          this.drained = true;
          this.port.postMessage("idle");
        }
      }
    }
    // Mono source, stereo sink.
    for (let channel = 1; channel < output.length; channel++) output[channel]!.set(out);
    return true;
  }
}

registerProcessor("capture", CaptureProcessor);
registerProcessor("playback", PlaybackProcessor);
