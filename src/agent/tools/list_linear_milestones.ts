import { defineTool } from "eve/tools";
import { z } from "zod";
import { companyRequest, configuredList } from "../lib/company.ts";

export default defineTool({
  description:
    "List non-archived Linear milestones in projects accessible to allowed teams. Includes target dates, status, and project links. Optionally filter by a known project ID. Results are most recently updated first, not ordered by target date; follow pageInfo.endCursor when hasNextPage is true.",
  inputSchema: z.object({
    projectId: z.string().uuid().optional(),
    after: z.string().max(2000).optional(),
  }),
  async execute({ projectId, after }, ctx) {
    const teams = configuredList("LINEAR_TEAM_IDS");
    if (!teams.length) throw new Error("No Linear teams are configured");
    const response = await companyRequest<{
      errors?: unknown[];
      data: {
        projectMilestones: {
          nodes: unknown[];
          pageInfo: { hasNextPage: boolean; endCursor: string | null };
        };
      };
    }>(ctx, "LINEAR_CONNECTOR", "https://api.linear.app/graphql", {
      query: `query($filter: ProjectMilestoneFilter!, $after: String) {
        projectMilestones(first: 20, after: $after, orderBy: updatedAt, filter: $filter) {
          nodes {
            id name description targetDate status sortOrder createdAt updatedAt
            project { id name url }
          }
          pageInfo { hasNextPage endCursor }
        }
      }`,
      variables: {
        filter: {
          project: {
            accessibleTeams: { some: { id: { in: teams } } },
            ...(projectId ? { id: { eq: projectId } } : {}),
          },
        },
        after,
      },
    });
    if (response.errors?.length) throw new Error("Linear milestone query failed");
    return response.data.projectMilestones;
  },
});
