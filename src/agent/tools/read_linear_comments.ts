import { defineTool } from "eve/tools";
import { z } from "zod";
import { companyRequest, configuredList } from "../lib/company.ts";

export default defineTool({
  description:
    "Read comments and replies on an allowed Linear issue, project, or project update. Project reads include overview comments and update discussions; issue reads include description comments. Use a UUID returned by a Linear tool. Returns authors, dates, parent links, and source URLs. Follow pageInfo.endCursor when hasNextPage is true. Long bodies are marked bodyTruncated.",
  inputSchema: z.object({
    source: z.enum(["issue", "project", "project_update"]),
    id: z.string().uuid(),
    after: z.string().max(2000).optional(),
  }),
  async execute({ source, id, after }, ctx) {
    const teams = configuredList("LINEAR_TEAM_IDS");
    if (!teams.length) throw new Error("No Linear teams are configured");
    const projectScope = { accessibleTeams: { some: { id: { in: teams } } } };
    const issue = { id: { eq: id }, team: { id: { in: teams } } };
    const project = { id: { eq: id }, ...projectScope };
    const projectUpdate = { id: { eq: id }, project: projectScope };
    const sources =
      source === "issue"
        ? [{ issue }, { documentContent: { issue } }]
        : source === "project"
          ? [{ project }, { documentContent: { project } }, { projectUpdate: { project } }]
          : [{ projectUpdate }];

    const response = await companyRequest<{
      errors?: unknown[];
      data: {
        comments: {
          nodes: { body: string; [field: string]: unknown }[];
          pageInfo: { hasNextPage: boolean; endCursor: string | null };
        };
      };
    }>(ctx, "LINEAR_CONNECTOR", "https://api.linear.app/graphql", {
      query: `query($filter: CommentFilter!, $after: String) {
        comments(first: 20, after: $after, orderBy: createdAt, filter: $filter) {
          nodes {
            id body url createdAt updatedAt editedAt resolvedAt quotedText
            user { id name }
            botActor { name }
            parent { id url }
            projectUpdate { id url }
          }
          pageInfo { hasNextPage endCursor }
        }
      }`,
      variables: {
        // Replies can inherit their source through the parent comment.
        filter: { or: [...sources, { parent: { or: sources } }] },
        after,
      },
    });
    if (response.errors?.length) throw new Error("Linear comments unavailable");
    return {
      ...response.data.comments,
      nodes: response.data.comments.nodes.map((comment) => ({
        ...comment,
        body: comment.body.slice(0, 4000),
        bodyTruncated: comment.body.length > 4000,
      })),
    };
  },
});
