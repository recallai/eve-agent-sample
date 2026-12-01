import { defineTool } from "eve/tools";
import { z } from "zod";
import { companyRequest, configuredList } from "../lib/company.ts";

export default defineTool({
  description:
    "List or search non-archived Linear issues in allowed teams, most recently updated first. Includes due dates, lifecycle timestamps, and milestone assignments. Omit query to browse issues. Optionally filter by a known project ID, milestone ID, or assignee name. Follow pageInfo.endCursor when hasNextPage is true.",
  inputSchema: z.object({
    query: z.string().trim().max(200).optional(),
    projectId: z.string().uuid().optional(),
    milestoneId: z.string().uuid().optional(),
    assigneeName: z.string().trim().min(1).max(200).optional(),
    after: z.string().max(2000).optional(),
  }),
  async execute({ query, projectId, milestoneId, assigneeName, after }, ctx) {
    const teams = configuredList("LINEAR_TEAM_IDS");
    if (!teams.length) throw new Error("No Linear teams are configured");
    const response = await companyRequest<{
      errors?: unknown[];
      data: {
        issues: {
          nodes: unknown[];
          pageInfo: { hasNextPage: boolean; endCursor: string | null };
        };
      };
    }>(ctx, "LINEAR_CONNECTOR", "https://api.linear.app/graphql", {
      query: `query($filter: IssueFilter!, $after: String) {
        issues(first: 20, after: $after, orderBy: updatedAt, filter: $filter) {
          nodes {
            id identifier title description url
            dueDate createdAt updatedAt startedAt completedAt canceledAt
            team { id name }
            state { name type }
            assignee { id name }
            project { id name }
            projectMilestone { id name targetDate }
          }
          pageInfo { hasNextPage endCursor }
        }
      }`,
      variables: {
        filter: {
          team: { id: { in: teams } },
          ...(query ? { title: { containsIgnoreCase: query } } : {}),
          ...(projectId ? { project: { id: { eq: projectId } } } : {}),
          ...(milestoneId ? { projectMilestone: { id: { eq: milestoneId } } } : {}),
          ...(assigneeName ? { assignee: { name: { eqIgnoreCase: assigneeName } } } : {}),
        },
        after,
      },
    });
    if (response.errors?.length) throw new Error("Linear query failed");
    return response.data.issues;
  },
});
