import { readFileSync } from "node:fs";
import type { PullRequest } from "./git.js";
import { SetupError } from "./types.js";

const MARKER = "<!-- config-ripple -->";

/** The pull request that started this GitHub Actions job, if there is one. */
export function currentPullRequest(env: NodeJS.ProcessEnv = process.env): PullRequest | undefined {
  if (!env.GITHUB_EVENT_PATH) return undefined;
  if (env.GITHUB_EVENT_NAME === "pull_request_target") {
    throw new SetupError(
      'Use the "pull_request" trigger. With "pull_request_target", code from a fork would run with write access to your repo.',
    );
  }
  const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8")) as {
    pull_request?: { number: number; base: { sha: string }; head: { sha: string } };
  };
  const pull = event.pull_request;
  return pull && { number: pull.number, baseSha: pull.base.sha, headSha: pull.head.sha };
}

/**
 * Write the job summary, and keep one comment on the pull request up to date.
 * A new comment is only made when there is something to say.
 */
export async function publish(body: string, worthComment: boolean, pull: PullRequest | undefined): Promise<void> {
  const core = await import("@actions/core");
  if (process.env.GITHUB_STEP_SUMMARY) await core.summary.addRaw(body, true).write();
  if (!pull) return;
  const token = process.env.GITHUB_TOKEN;
  if (!token) {
    core.notice("No pull request comment, because GITHUB_TOKEN is not set. The result is in the job summary.", { title: "config-ripple" });
    return;
  }
  const { getOctokit } = await import("@actions/github");
  const [owner = "", repo = ""] = (process.env.GITHUB_REPOSITORY ?? "").split("/");
  const { rest, paginate } = getOctokit(token);
  try {
    const comments = await paginate(rest.issues.listComments, { owner, repo, issue_number: pull.number, per_page: 100 });
    // An outsider could copy the marker into their own comment, so only trusted authors count.
    const existing = comments.find(
      ({ body, user, author_association }) =>
        body?.startsWith(MARKER) && (user?.type === "Bot" || /^(OWNER|MEMBER|COLLABORATOR)$/.test(author_association)),
    );
    const text = `${MARKER}\n${body}`;
    if (existing) {
      if (existing.body !== text) await rest.issues.updateComment({ owner, repo, comment_id: existing.id, body: text });
    } else if (worthComment) await rest.issues.createComment({ owner, repo, issue_number: pull.number, body: text });
  } catch (error) {
    // Pull requests from forks get a read-only token. The summary has the result.
    const { status, message } = error as { status?: number; message: string };
    const reason = status === 403 || status === 404 ? "this job may not write comments" : message;
    core.notice(`No pull request comment, because ${reason}. The result is in the job summary.`, { title: "config-ripple" });
  }
}
