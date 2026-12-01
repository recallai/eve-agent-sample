import { defineTool } from "eve/tools";
import { z } from "zod";
import { companyRequest, requireAllowed } from "../lib/company.ts";
import { safeRepoPath } from "../../security.ts";

export default defineTool({
  description:
    "Read a configured GitHub repository at a branch or commit. Empty path lists the root; return exact commit SHA for PR proposals.",
  inputSchema: z.object({
    repository: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
    ref: z.string().min(1).max(200),
    path: z.string().max(300),
  }),
  async execute({ repository, ref, path }, ctx) {
    requireAllowed("GITHUB_REPOSITORIES", repository);
    if (path && !safeRepoPath(path)) throw new Error("Unsafe repository path");
    const root = `https://api.github.com/repos/${repository}`;
    const commit = await companyRequest<{ sha: string }>(
      ctx,
      "GITHUB_CONNECTOR",
      `${root}/commits/${encodeURIComponent(ref)}`,
    );
    const data = await companyRequest<unknown>(
      ctx,
      "GITHUB_CONNECTOR",
      `${root}/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${commit.sha}`,
    );
    if (Array.isArray(data))
      return {
        commit: commit.sha,
        entries: data.map((entry) => ({ path: entry.path, type: entry.type })),
      };
    const file = z
      .object({
        type: z.literal("file"),
        content: z.string(),
        encoding: z.literal("base64"),
        html_url: z.string(),
        size: z.number().max(100000),
      })
      .parse(data);
    return {
      commit: commit.sha,
      path,
      url: file.html_url,
      content: Buffer.from(file.content, "base64").toString("utf8"),
    };
  },
});
