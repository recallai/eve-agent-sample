// The bot's camera tile. The mode is recomputed every animation frame from
// turn state, so the tile always matches what's audible: "Speaking" lasts
// exactly as long as playback does.

type Mode =
  "connecting" | "idle" | "waiting" | "passed" | "working" | "speaking" | "ended" | "error";

interface View {
  mode: Mode;
  label: string;
  sub: string;
}

const VIEWS = {
  idle: { mode: "idle", label: "Listening", sub: 'Say "agent" to ask a question' },
  waiting: { mode: "waiting", label: "Waiting my turn", sub: "People are talking" },
  passed: { mode: "passed", label: "Not for me", sub: "Staying quiet" },
  speaking: { mode: "speaking", label: "Speaking", sub: "" },
} satisfies Record<string, View>;

const BAR_COUNT = 48; // 24 frequency bins, mirrored left/right around the orb
const PASSED_MS = 2500;
const DECIDING_MS = 4000;
const CAPTION_MS = 8000;

export interface LevelSource {
  isPlaying: boolean;
  outputAnalyser: AnalyserNode;
}

export class Tile {
  audio: LevelSource | null = null;

  private stage = element("stage");
  private label = element("statusLabel");
  private sub = element("statusSub");
  private captionEl = element("caption");
  private bars: HTMLElement[] = [];
  private bins = new Uint8Array(128);

  private fatal: View | null = { mode: "connecting", label: "Connecting…", sub: "" };
  private othersTalking = false;
  private decidingUntil = 0; // turn ended, agent hasn't said whether it was addressed
  private passedUntil = 0;
  private captionUntil = 0;
  private captionSource: (() => string) | null = null;
  private runningTool: { label: string; sub: string } | null = null; // a tool is running
  private rendered = "";

  constructor() {
    const ring = element("ring");
    for (let i = 0; i < BAR_COUNT; i++) {
      const bar = document.createElement("span");
      bar.style.setProperty("--a", `${(360 / BAR_COUNT) * i}deg`);
      ring.append(bar);
      this.bars.push(bar);
    }
    const frame = () => {
      this.draw();
      requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  }

  // Each event method redraws right away, in case animation frames are paused.

  ready(): void {
    this.fatal = null;
    this.draw();
  }

  fail(mode: "error" | "ended", label: string, sub = ""): void {
    this.fatal = { mode, label, sub };
    this.draw();
  }

  speechStarted(): void {
    this.othersTalking = true;
    this.passedUntil = 0;
    this.draw();
  }

  speechStopped(): void {
    this.othersTalking = false;
    this.decidingUntil = performance.now() + DECIDING_MS;
    this.draw();
  }

  decided(): void {
    this.decidingUntil = 0;
    this.draw();
  }

  skipped(): void {
    this.decidingUntil = 0;
    this.passedUntil = performance.now() + PASSED_MS;
    this.draw();
  }

  /** Shows a tool at work, e.g. working("Checking the weather", "Chicago, Illinois"); null clears it. */
  working(label: string | null, sub = ""): void {
    this.decidingUntil = 0;
    this.runningTool = label === null ? null : { label, sub };
    this.draw();
  }

  caption(text: string, { error = false } = {}): void {
    this.captionSource = null;
    this.captionEl.textContent = text;
    this.captionEl.classList.toggle("error", error);
    this.captionUntil = performance.now() + CAPTION_MS;
    this.draw();
  }

  private view(): View {
    const now = performance.now();
    if (this.fatal) return this.fatal;
    if (this.audio?.isPlaying) return VIEWS.speaking;
    if (this.runningTool) return { mode: "working", ...this.runningTool };
    if (this.othersTalking || this.decidingUntil > now) return VIEWS.waiting;
    if (this.passedUntil > now) return VIEWS.passed;
    return VIEWS.idle;
  }

  /** Captions the agent as it speaks: `spokenText` is read every frame. */
  liveCaption(spokenText: () => string): void {
    this.captionSource = spokenText;
    this.captionEl.classList.remove("error");
  }

  private draw(): void {
    const view = this.view();
    const key = `${view.mode}|${view.label}|${view.sub}`;
    if (key !== this.rendered) {
      this.stage.dataset.mode = view.mode;
      this.label.textContent = view.label;
      this.sub.textContent = view.sub;
      this.rendered = key;
    }
    const spoken = this.captionSource?.();
    if (spoken && spoken !== this.captionEl.textContent) {
      this.captionEl.textContent = spoken;
      this.captionUntil = performance.now() + CAPTION_MS;
    }
    const showCaption = view.mode === "speaking" || performance.now() < this.captionUntil;
    this.captionEl.classList.toggle("show", showCaption);
    this.drawLevels(view.mode);
  }

  /** The ring follows the agent's own voice, and rests while anyone else talks. */
  private drawLevels(mode: Mode): void {
    const audio = mode === "speaking" ? this.audio : null;
    audio?.outputAnalyser.getByteFrequencyData(this.bins);
    let total = 0;
    const half = BAR_COUNT / 2;
    for (let i = 0; i < half; i++) {
      // Bins 2..25 cover roughly 190 Hz - 2.4 kHz at 24 kHz, where voices live.
      const level = audio ? this.bins[i + 2] / 255 : 0;
      total += level;
      const height = (0.08 + level * 0.92).toFixed(3);
      this.bars[i].style.setProperty("--h", height);
      this.bars[BAR_COUNT - 1 - i].style.setProperty("--h", height);
    }
    this.stage.style.setProperty("--level", (total / half).toFixed(3));
  }
}

function element(id: string): HTMLElement {
  const el = document.getElementById(id);
  if (!el) throw new Error(`#${id} missing from agent.html`);
  return el;
}
