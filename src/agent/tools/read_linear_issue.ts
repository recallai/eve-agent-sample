import { defineTool } from "eve/tools";
import { z } from "zod";
import { companyRequest, requireAllowed } from "../lib/company.ts";

export default defineTool({
  description:
    "Read a specific Linear issue by UUID or identifier (for example ENG-123), including due date, lifecycle timestamps, status, and milestone assignment. Only allowed teams are returned.",
  inputSchema: z.object({ id: z.string().min(1).max(100) }),
  async execute({ id }, ctx) {
    const result = await companyRequest<{
      errors?: unknown[];
      data: {
        issue: {
          id: string;
          title: string;
          description: string | null;
          url: string;
          team: { id: string };
        };
      };
    }>(ctx, "LINEAR_CONNECTOR", "https://api.linear.app/graphql", {
      query: `query($id: String!) {
        issue(id: $id) {
          id identifier title description url
          dueDate createdAt updatedAt startedAt completedAt canceledAt
          team { id name }
          state { name type }
          assignee { id name }
          project { id name }
          projectMilestone { id name targetDate }
        }
      }`,
      variables: { id },
    });
    if (result.errors?.length || !result.data.issue) throw new Error("Linear issue unavailable");
    requireAllowed("LINEAR_TEAM_IDS", result.data.issue.team.id);
    return result.data.issue;
  },
});
