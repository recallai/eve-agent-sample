import type { Visual } from "../shared/domain.ts";

/** Render typed content only. Model text is never treated as HTML, CSS, or JavaScript. */
export function renderVisual(container: HTMLElement, visual: Visual | null): void {
  container.replaceChildren();
  container.hidden = !visual;
  if (!visual) return;
  const title = document.createElement("h2");
  title.textContent = visual.title;
  container.append(title);
  if (visual.kind === "chart") {
    const canvas = document.createElement("canvas");
    canvas.width = 1160;
    canvas.height = 480;
    canvas.setAttribute("role", "img");
    canvas.setAttribute(
      "aria-label",
      visual.labels.map((label, i) => `${label}: ${visual.values[i]} ${visual.unit}`).join("; "),
    );
    container.append(canvas);
    const ctx = canvas.getContext("2d")!;
    const min = Math.min(0, ...visual.values),
      max = Math.max(0, ...visual.values);
    const span = max - min || 1;
    const x = (value: number) => 240 + ((value - min) / span) * 780;
    const rowHeight = Math.min(60, 400 / visual.labels.length);
    ctx.font = "20px system-ui";
    visual.labels.forEach((label, i) => {
      const y = 30 + i * rowHeight;
      ctx.fillStyle = "#b8c7d8";
      ctx.textAlign = "right";
      ctx.fillText(label, 220, y + rowHeight * 0.5, 205);
      ctx.fillStyle = "#7ce4c0";
      ctx.fillRect(
        Math.min(x(0), x(visual.values[i])),
        y,
        Math.max(2, Math.abs(x(visual.values[i]) - x(0))),
        rowHeight * 0.7,
      );
      ctx.fillStyle = "#eef5ff";
      ctx.textAlign = "left";
      ctx.fillText(`${visual.values[i]} ${visual.unit}`, 1040, y + rowHeight * 0.5, 115);
    });
  } else {
    const element = document.createElement(visual.kind === "video" ? "video" : "img");
    element.src = visual.url;
    if (element instanceof HTMLVideoElement) {
      element.autoplay = true;
      element.muted = true;
      element.loop = true;
      element.playsInline = true;
      element.controls = true;
    } else element.alt = visual.title;
    container.append(element);
  }
  const source = document.createElement("p");
  source.className = "source";
  source.textContent = visual.source;
  container.append(source);
}
