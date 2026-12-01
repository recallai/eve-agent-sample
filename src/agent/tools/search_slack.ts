import { defineTool } from "eve/tools";
import { z } from "zod";
import { companyRequest, configuredList } from "../lib/company.ts";

export default defineTool({
  description:
    "Search recent messages in explicitly allowed company Slack channels. Scans up to 100 recent messages per channel; this is not a complete workspace search. Returns evidence and permalinks.",
  inputSchema: z.object({ query: z.string().trim().min(1).max(300) }),
  async execute({ query }, ctx) {
    const channels = configuredList("SLACK_CHANNEL_IDS");
    if (!channels.length) throw new Error("No company Slack channels are configured");
    const terms = query
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/gu)
      .filter((term) => term.length > 2);
    if (!terms.length) return { matches: [], scope: "No searchable words" };
    const workspace = await companyRequest<{ ok: boolean; url: string }>(
      ctx,
      "SLACK_CONNECTOR",
      "https://slack.com/api/auth.test",
    );
    if (!workspace.ok) throw new Error("Slack grant is not authorized");
    const origin = new URL(workspace.url);
    if (origin.protocol !== "https:" || !origin.hostname.endsWith(".slack.com"))
      throw new Error("Invalid Slack workspace URL");
    const results: { text: string; url: string; channelId: string; score: number }[] = [];
    for (const channel of channels.slice(0, 10)) {
      if (!/^[A-Z0-9]+$/.test(channel)) throw new Error("Slack allowlist must contain channel IDs");
      const params = new URLSearchParams({ channel, limit: "100" });
      const data = await companyRequest<{
        ok: boolean;
        messages?: { text?: string; ts: string }[];
      }>(ctx, "SLACK_CONNECTOR", `https://slack.com/api/conversations.history?${params}`);
      if (!data.ok)
        throw new Error("Slack history failed; check history scopes and channel membership");
      results.push(
        ...(data.messages ?? [])
          .map((message) => ({
            text: (message.text ?? "").slice(0, 8000),
            url: `${origin.origin}/archives/${channel}/p${message.ts.replace(".", "")}`,
            channelId: channel,
            score: terms.filter((term) => (message.text ?? "").toLowerCase().includes(term)).length,
          }))
          .filter((message) => message.score > 0),
      );
    }
    return {
      matches: results.sort((a, b) => b.score - a.score).slice(0, 20),
      scope:
        "At most 100 recent top-level messages per channel, first 10 configured channels. Thread replies and older messages may be absent; absence is not evidence that something was never discussed.",
    };
  },
});
