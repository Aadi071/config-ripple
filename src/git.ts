import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, renameSync, rmSync } from "node:fs";
import { promisify } from "node:util";
import { SetupError } from "./types.js";

const execute = promisify(execFile);

export async function git(root: string, ...args: string[]): Promise<string> {
  const { stdout } = await execute("git", args, { cwd: root, maxBuffer: 1 << 30, windowsHide: true });
  return stdout;
}

const attempt = async (root: string, ...args: string[]): Promise<string | undefined> => {
  try {
    return (await git(root, ...args)).trim() || undefined;
  } catch {
    return undefined;
  }
};

const list = (output: string): string[] => output.split("\0").filter(Boolean);

export async function findRoot(dir: string): Promise<string> {
  const root = existsSync(dir) ? await attempt(dir, "rev-parse", "--show-toplevel") : undefined;
  if (!root) throw new SetupError(`Not a Git repository: ${dir}`);
  return realpathSync.native(root);
}

export async function commitOf(root: string, ref: string): Promise<string> {
  // A CI checkout often has only the remote branch.
  for (const name of [ref, `origin/${ref}`]) {
    const commit = name.startsWith("-") ? undefined : await attempt(root, "rev-parse", "--verify", "--quiet", `${name}^{commit}`);
    if (commit) return commit;
  }
  throw new SetupError(`Git does not know "${ref}". In GitHub Actions, set "fetch-depth: 0" on actions/checkout.`);
}

/** Where the two branches split. Newer commits on the base branch are not part of the change. */
export async function splitPoint(root: string, base: string, head: string): Promise<string> {
  const commit = await attempt(root, "merge-base", base, head);
  if (commit) return commit;
  throw new SetupError(
    `Git finds no common commit for ${base.slice(0, 9)} and ${head.slice(0, 9)}. ` +
      `In GitHub Actions, set "fetch-depth: 0" on actions/checkout.`,
  );
}

export interface PullRequest {
  number: number;
  baseSha: string;
  headSha: string;
}

/** The base commit of a pull request, also in the shallow clone that actions/checkout makes. */
export async function pullRequestBase(root: string, { baseSha, headSha }: PullRequest): Promise<string> {
  // The raw commit names its parents, even when a shallow clone does not have them.
  const parents = [...(await git(root, "cat-file", "commit", "HEAD")).matchAll(/^parent (\w+)$/gm)].map((match) => match[1]!);
  const merged = parents[1] === headSha ? parents[0] : undefined;
  await fetchMissing(root, merged ?? baseSha);
  return merged ?? splitPoint(root, await commitOf(root, baseSha), "HEAD");
}

async function fetchMissing(root: string, commit: string): Promise<void> {
  if (await attempt(root, "cat-file", "-t", commit)) return;
  try {
    // Only a shallow clone can lack the commit, so a depth of 1 does not cut off any history.
    await git(root, "fetch", "--quiet", "--no-tags", "--depth=1", "origin", commit);
  } catch {
    throw new SetupError(`Could not get the base commit ${commit.slice(0, 9)}. Set "fetch-depth: 0" on actions/checkout.`);
  }
}

/** Files in the working folder that Git tracks or would track. */
export async function currentFiles(root: string): Promise<string[]> {
  const [present, deleted] = await Promise.all([
    git(root, "ls-files", "-z", "--cached", "--others", "--exclude-standard"),
    git(root, "ls-files", "-z", "--deleted"),
  ]);
  const gone = new Set(list(deleted));
  return [...new Set(list(present))].filter((file) => !gone.has(file)).sort();
}

export const filesAt = async (root: string, commit: string): Promise<string[]> =>
  list(await git(root, "ls-tree", "-r", "-z", "--name-only", commit));

/** Files that differ between a commit and the working folder. */
export async function changedFiles(root: string, base: string): Promise<string[]> {
  const [changed, untracked] = await Promise.all([
    git(root, "diff", "--name-only", "-z", "--no-renames", "--no-ext-diff", base),
    git(root, "ls-files", "-z", "--others", "--exclude-standard"),
  ]);
  return [...list(changed), ...list(untracked)];
}

/** Check out a commit in its own folder, without running the repo's Git hooks. */
export async function addWorktree(root: string, commit: string, dir: string, noHooks: string): Promise<void> {
  mkdirSync(noHooks, { recursive: true });
  const settings = ["-c", `core.hooksPath=${noHooks}`, "-c", "core.longpaths=true", "-c", "advice.detachedHead=false"];
  await execute("git", [...settings, "worktree", "add", "--quiet", "--detach", dir, commit], {
    cwd: root,
    maxBuffer: 1 << 30,
    windowsHide: true,
    env: { ...process.env, GIT_LFS_SKIP_SMUDGE: "1" },
  });
}

/** Synchronous, so that it also works while the program is being stopped. */
export function removeWorktree(root: string, dir: string): void {
  // Git would delete the files itself, which is slow. When they are gone, it only forgets the checkout.
  try {
    renameSync(dir, `${dir}-old`);
  } catch {
    // On Windows, a program that still has a file open prevents this. Deleting can wait for it.
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
  try {
    execFileSync("git", ["worktree", "remove", "--force", dir], { cwd: root, stdio: "ignore", windowsHide: true });
  } catch {
    // Git never got as far as adding it. The error that caused this is the one to show.
  }
}
