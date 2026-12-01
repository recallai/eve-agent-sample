import { renderVisual } from "./media.ts";
const key = new URLSearchParams(location.search).get("key") ?? "";
history.replaceState(null, "", location.pathname);
const container = document.querySelector<HTMLElement>("#visual")!;
fetch(`${location.pathname}/data?key=${encodeURIComponent(key)}`)
  .then(async (response) => {
    if (!response.ok) throw new Error("This visual link is invalid or expired.");
    const data = await response.json();
    renderVisual(container, data.visual);
  })
  .catch((error) => {
    container.hidden = false;
    container.textContent = error.message;
  });
