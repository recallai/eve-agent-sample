import { defineTool } from "eve/tools";
import { z } from "zod";

export default defineTool({
  description: "Search saved summaries and decisions from earlier meetings for this company.",
  inputSchema: z.object({ query: z.string().min(1).max(300) }),
  async execute({ query }, ctx) {
    const base = process.env.MEETING_SERVICE_URL;
    const secret = process.env.BRIDGE_API_KEY;
    if (!base || !secret || secret.length < 32)
      throw new Error("Meeting memory bridge is not configured");
    const origin = new URL(base);
    if (origin.protocol !== "https:" && !["127.0.0.1", "localhost"].includes(origin.hostname))
      throw new Error("Memory bridge requires HTTPS");
    const url = new URL(`/internal/sessions/${encodeURIComponent(ctx.session.id)}/memory`, base);
    url.searchParams.set("query", query);
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${secret}` },
      redirect: "error",
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) throw new Error(`Meeting memory returned ${response.status}`);
    return response.json();
  },
});
