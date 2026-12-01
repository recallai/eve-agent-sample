import { defineTool } from "eve/tools";
import { z } from "zod";
import { companyRequest, requireAllowed } from "../lib/company.ts";

export default defineTool({
  description:
    "Read a page of messages from an allowed Slack channel. Follow nextCursor to inspect older history when recent search is insufficient. Does not include thread replies.",
  inputSchema: z.object({
    channelId: z.string().regex(/^[A-Z0-9]+$/),
    cursor: z.string().max(2000).optional(),
  }),
  async execute({ channelId, cursor }, ctx) {
    requireAllowed("SLACK_CHANNEL_IDS", channelId);
    const params = new URLSearchParams({ channel: channelId, limit: "50" });
    if (cursor) params.set("cursor", cursor);
    const result = await companyRequest<{
      ok: boolean;
      messages: { text?: string; ts: string; user?: string }[];
      response_metadata?: { next_cursor?: string };
      has_more?: boolean;
    }>(ctx, "SLACK_CONNECTOR", `https://slack.com/api/conversations.history?${params}`);
    if (!result.ok) throw new Error("Slack history unavailable");
    return {
      channelId,
      messages: result.messages.map((message) => ({
        text: (message.text ?? "").slice(0, 8000),
        timestamp: message.ts,
        userId: message.user,
      })),
      nextCursor: result.response_metadata?.next_cursor ?? null,
      hasMore: Boolean(result.has_more),
    };
  },
});
