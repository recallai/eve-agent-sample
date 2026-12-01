import { defineTool } from "eve/tools";
import { z } from "zod";
import { companyRequest, configuredList } from "../lib/company.ts";

export default defineTool({
  description:
    "Read a project's posted Linear updates, including text, health, author, dates, URLs, and comment counts. The project must be accessible to an allowed team. Use read_linear_comments with source project_update for discussion on a returned update ID. Follow pageInfo.endCursor when hasNextPage is true. Long bodies are marked bodyTruncated.",
  inputSchema: z.object({
    projectId: z.string().uuid(),
    after: z.string().max(2000).optional(),
  }),
  async execute({ projectId, after }, ctx) {
    const teams = configuredList("LINEAR_TEAM_IDS");
    if (!teams.length) throw new Error("No Linear teams are configured");
    const response = await companyRequest<{
      errors?: unknown[];
      data: {
        projectUpdates: {
          nodes: { body: string; [field: string]: unknown }[];
          pageInfo: { hasNextPage: boolean; endCursor: string | null };
        };
      };
    }>(ctx, "LINEAR_CONNECTOR", "https://api.linear.app/graphql", {
      query: `query($projectId: ID!, $teams: [ID!]!, $after: String) {
        projectUpdates(first: 10, after: $after, orderBy: createdAt,
          filter: { project: { id: { eq: $projectId },
            accessibleTeams: { some: { id: { in: $teams } } } } }) {
          nodes {
            id body health url createdAt updatedAt editedAt commentCount
            user { id name }
          }
          pageInfo { hasNextPage endCursor }
        }
      }`,
      variables: { projectId, teams, after },
    });
    if (response.errors?.length) throw new Error("Linear project updates unavailable");
    return {
      ...response.data.projectUpdates,
      nodes: response.data.projectUpdates.nodes.map((update) => ({
        ...update,
        body: update.body.slice(0, 8000),
        bodyTruncated: update.body.length > 8000,
      })),
    };
  },
});
