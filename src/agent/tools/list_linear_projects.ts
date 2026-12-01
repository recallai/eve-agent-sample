import { defineTool } from "eve/tools";
import { z } from "zod";
import { companyRequest, configuredList } from "../lib/company.ts";

export default defineTool({
  description:
    "List non-archived Linear projects accessible to allowed teams, most recently updated first. Includes status, planned start and target dates with their precision, lifecycle timestamps, and IDs for filtering issues or milestones. Follow pageInfo.endCursor when hasNextPage is true.",
  inputSchema: z.object({ after: z.string().max(2000).optional() }),
  async execute({ after }, ctx) {
    const teams = configuredList("LINEAR_TEAM_IDS");
    if (!teams.length) throw new Error("No Linear teams are configured");
    const response = await companyRequest<{
      errors?: unknown[];
      data: {
        projects: {
          nodes: unknown[];
          pageInfo: { hasNextPage: boolean; endCursor: string | null };
        };
      };
    }>(ctx, "LINEAR_CONNECTOR", "https://api.linear.app/graphql", {
      query: `query($teams: [ID!]!, $after: String) {
        projects(first: 20, after: $after, orderBy: updatedAt,
          filter: { accessibleTeams: { some: { id: { in: $teams } } } }) {
          nodes {
            id name description url
            status { name type }
            startDate startDateResolution targetDate targetDateResolution
            createdAt updatedAt startedAt completedAt canceledAt
          }
          pageInfo { hasNextPage endCursor }
        }
      }`,
      variables: { teams, after },
    });
    if (response.errors?.length) throw new Error("Linear project query failed");
    return response.data.projects;
  },
});
