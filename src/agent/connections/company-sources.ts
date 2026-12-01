import { defineDynamic, defineMcpClientConnection } from "eve/connections";
import { connect } from "@vercel/connect/eve";
import { z } from "zod";

// Additional company sources: Notion, Drive, a warehouse, or an internal MCP service.
// Configuration belongs to the operator, never to a participant or model tool argument.
const sourcesSchema = z
  .array(
    z.object({
      name: z.string().regex(/^[a-z][a-z0-9-]*$/),
      url: z.string().url(),
      connector: z.string().min(1),
      description: z.string().min(1),
      tools: z.array(z.string().min(1)).min(1),
    }),
  )
  .max(20);

export default defineDynamic({
  events: {
    "session.started": async () => {
      const sources = sourcesSchema.parse(JSON.parse(process.env.COMPANY_MCP_SOURCES ?? "[]"));
      return Object.fromEntries(
        sources.map((source) => {
          const url = new URL(source.url);
          if (url.protocol !== "https:" || url.username || url.password)
            throw new Error("Company MCP sources require HTTPS");
          return [
            source.name,
            defineMcpClientConnection({
              url: url.href,
              instanceKey: `${process.env.COMPANY_ID}:${source.name}`,
              description: source.description,
              auth: connect({ connector: source.connector, principalType: "app" }),
              tools: { allow: source.tools },
            }),
          ];
        }),
      );
    },
  },
});
