import { ServiceError } from "./errors.ts";
import type { Action } from "../shared/domain.ts";
import { safeRepoPath } from "../security.ts";
import type { Config } from "./config.ts";
import type { Brain } from "./brain.ts";

/** External writes have no automatic retry: timeouts may mean the write succeeded. */
async function api<T>(url: string, token: string, body?: unknown, method = "POST"): Promise<T> {
  const response = await fetch(url, {
    method: body === undefined ? "GET" : method,
    headers: {
      Authorization: token,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: "error",
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok)
    throw new ServiceError(`External request failed (${response.status}); inspect before retrying`);
  return response.json() as Promise<T>;
}

export function createActionExecutor(config: Config, brain: Brain) {
  return async (action: Action): Promise<string> => {
    const proposal = action.proposal;
    if (action.status !== "running")
      throw new ServiceError("Action must be claimed by the review worker");
    if (proposal.kind === "analysis") return brain.analyze(action.meetingId, proposal.question);
    if (proposal.kind === "linear.update") {
      if (!config.linearTeams.includes(proposal.teamId) || !config.linearWriteKey)
        throw new ServiceError("Linear write access is not configured for this team");
      const graphql = async <T>(query: string, variables: unknown) => {
        const result = await api<{ data: T; errors?: unknown[] }>(
          "https://api.linear.app/graphql",
          config.linearWriteKey,
          { query, variables },
        );
        if (result.errors?.length)
          throw new ServiceError("Linear rejected the request; inspect before retrying");
        return result.data;
      };
      const current = await graphql<{ issue: { id: string; team: { id: string } } }>(
        "query($id:String!){issue(id:$id){id team{id}}}",
        { id: proposal.issueId },
      );
      if (current.issue.team.id !== proposal.teamId)
        throw new ServiceError("Issue does not belong to the approved team");
      const result = await graphql<{ issueUpdate: { success: boolean; issue: { url: string } } }>(
        "mutation($id:String!,$input:IssueUpdateInput!){issueUpdate(id:$id,input:$input){success issue{url}}}",
        { id: current.issue.id, input: { description: proposal.description } },
      );
      if (!result.issueUpdate.success) throw new ServiceError("Linear update failed");
      return result.issueUpdate.issue.url;
    }
    if (!config.repositories.includes(proposal.repository) || !config.githubWriteToken)
      throw new ServiceError("Repository is not allowed for writes");
    if (proposal.files.some((file) => !safeRepoPath(file.path)))
      throw new ServiceError("Unsafe repository path or workflow edit");
    if (new Set(proposal.files.map((f) => f.path)).size !== proposal.files.length)
      throw new ServiceError("Duplicate file paths");
    const root = `https://api.github.com/repos/${proposal.repository}`;
    const gh = <T>(suffix: string, body?: unknown) =>
      api<T>(root + suffix, `Bearer ${config.githubWriteToken}`, body);
    const branch = `meeting-agent/${action.id}`;
    // Deterministic branch permits reconciliation after a lost response, without duplicate PRs.
    const existing = await gh<{ html_url: string }[]>(
      `/pulls?state=all&head=${encodeURIComponent(proposal.repository.split("/")[0] + ":" + branch)}`,
    );
    if (existing.length) return existing[0].html_url;
    const base = await gh<{ sha: string; commit: { tree: { sha: string } } }>(
      `/commits/${encodeURIComponent(proposal.baseBranch)}`,
    );
    if (base.sha !== proposal.baseSha)
      throw new ServiceError(
        "Base branch changed since this patch was prepared; regenerate and review it",
      );
    const tree = await gh<{ sha: string }>("/git/trees", {
      base_tree: base.commit.tree.sha,
      tree: proposal.files.map((file) => ({
        path: file.path,
        mode: "100644",
        type: "blob",
        content: file.content,
      })),
    });
    const commit = await gh<{ sha: string }>("/git/commits", {
      message: proposal.title,
      tree: tree.sha,
      parents: [base.sha],
    });
    await gh("/git/refs", { ref: `refs/heads/${branch}`, sha: commit.sha });
    const pr = await gh<{ html_url: string }>("/pulls", {
      title: proposal.title,
      body: `${proposal.body}\n\nGenerated from meeting ${action.meetingId}. Draft: code has not been executed or tested by this service.`,
      head: branch,
      base: proposal.baseBranch,
      draft: true,
    });
    return pr.html_url;
  };
}
