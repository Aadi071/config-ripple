import { existsSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import picomatch from "picomatch";
import { compare, strictestFirst, type Pair } from "./compare.js";
import { ignoreTest, loadConfig, type Config } from "./config.js";
import {
  addWorktree,
  changedFiles,
  commitOf,
  currentFiles,
  filesAt,
  findRoot,
  pullRequestBase,
  removeWorktree,
  splitPoint,
  type PullRequest,
} from "./git.js";
import { install, isDependencyFile, lockfileFinder, lockfileFolders, packageChanges, refusePlugAndPlay } from "./install.js";
import { normalize } from "./normalize.js";
import { eslint } from "./plugins/eslint.js";
import { typescript } from "./plugins/typescript.js";
import { deleteFolder, stopAll } from "./process.js";
import { relatedFiles } from "./related.js";
import { SetupError, type Change, type ConfigPlugin, type Label, type Report, type Roots, type Settings, type ToolReport } from "./types.js";

export interface Options {
  /** Any folder in the repo. */
  dir: string;
  /** Branch, tag or commit to compare with. Not needed with `pullRequest`. */
  base?: string;
  /** Branch, tag or commit to check. Default: the working folder, with uncommitted changes. */
  head?: string;
  pullRequest?: PullRequest;
  configFile?: string;
  /** Called with short progress messages. */
  log?: (message: string) => void;
}

export interface Result {
  report: Report;
  exitCode: 0 | 1 | 2;
}

export async function check(options: Options): Promise<Result> {
  const root = await findRoot(options.dir);
  const temporary = realpathSync.native(mkdtempSync(path.join(tmpdir(), "config-ripple-")));
  const worktrees: string[] = [];
  const cleanUp = (): void => {
    for (const dir of worktrees.splice(0)) removeWorktree(root, dir);
    deleteFolder(temporary);
  };
  const stop = (): void => {
    stopAll();
    cleanUp();
    process.exit(130);
  };
  process.once("SIGINT", stop).once("SIGTERM", stop);

  const checkOut = async (name: string, commit: string): Promise<string> => {
    const dir = path.join(temporary, name);
    worktrees.push(dir);
    await addWorktree(root, commit, dir, path.join(temporary, "no-hooks"));
    return dir;
  };

  try {
    return await compareSides(root, options, temporary, checkOut);
  } finally {
    process.off("SIGINT", stop).off("SIGTERM", stop);
    cleanUp();
  }
}

async function compareSides(
  root: string,
  { base, head, pullRequest, configFile, log = () => {} }: Options,
  temporary: string,
  checkOut: (name: string, commit: string) => Promise<string>,
): Promise<Result> {
  const headCommit = head === undefined ? undefined : await commitOf(root, head);
  let baseCommit: string;
  if (base !== undefined) baseCommit = await splitPoint(root, await commitOf(root, base), headCommit ?? "HEAD");
  else if (pullRequest) baseCommit = await pullRequestBase(root, pullRequest);
  else throw new SetupError("Say what to compare with, for example: --base main");

  const headRoot = headCommit === undefined ? root : await checkOut("head", headCommit);
  const config = loadConfig(headRoot, configFile);
  const report: Report = { base: baseCommit, head: headCommit ?? "working folder", compared: false, tools: [], changes: [], packages: [] };

  // Step 1: is there anything to check?
  const [changed, headFiles] = await Promise.all([changedFiles(headRoot, baseCommit), currentFiles(headRoot)]);
  const tools = (await loadPlugins(headRoot, config, temporary)).map((plugin) => {
    const matches = picomatch(plugin.configFiles, { dot: true });
    const { files, complete } = relatedFiles(headRoot, headFiles.filter((file) => matches(file)), headFiles);
    const changedConfigFiles = changed.filter((file) => matches(file) || files.has(file));
    // A config that reads files in unknown ways may depend on any code or data file.
    const unsure = !complete && changed.some((file) => /\.([mc]?[jt]s|json[c5]?|ya?ml)$/.test(file) && !isDependencyFile(file));
    const label: Label = changedConfigFiles.length || unsure ? "possibly-intended" : "hidden";
    return { plugin, matches, changedConfigFiles, label };
  });
  if (!changed.some(isDependencyFile) && !tools.some((tool) => tool.changedConfigFiles.length)) return { report, exitCode: 0 };
  report.compared = true;

  // Step 2: prepare both versions.
  const baseFiles = await filesAt(root, baseCommit);
  const inHead = new Set(headFiles);
  const common = baseFiles.filter((file) => inHead.has(file));
  const used = tools.filter(({ matches }) => baseFiles.some((file) => matches(file)) || headFiles.some((file) => matches(file)));
  if (!used.length) return { report, exitCode: 0 };
  const configs = (files: string[]): string[] => files.filter((file) => used.some(({ matches }) => matches(file)));

  // The config files of both sides count, because this change may be the one that adds them.
  let folders = lockfileFolders(configs([...baseFiles, ...headFiles]), baseFiles);
  if (!folders.length) throw new SetupError("The base version has no lockfile, so its dependencies cannot be known");
  if (headCommit === undefined) {
    for (const folder of folders) refusePlugAndPlay(path.join(headRoot, folder));
    folders = folders.filter((folder) => existsSync(path.join(headRoot, folder, "node_modules")));
    if (!folders.length) throw new SetupError("The dependencies are not installed. Install them first, for example with: npm ci");
  }
  const roots: Roots = { base: await checkOut("base", baseCommit), head: headRoot };
  const installAll = async (side: string, list: string[]): Promise<void> => {
    for (const folder of list) await install(side, folder);
  };
  log(`Installing the base version (${baseCommit.slice(0, 9)})`);
  const headInstall = headCommit === undefined ? Promise.resolve() : installAll(headRoot, lockfileFolders(configs(headFiles), headFiles));
  const installs = [installAll(roots.base, folders), headInstall];
  // Reading the new version does not have to wait for the base version.
  const headTargets = used.map(({ plugin }) => headInstall.then(() => plugin.targets(headRoot, common)));
  const everything = Promise.allSettled([...installs, ...headTargets]);
  try {
    await Promise.all(installs);
  } catch (error) {
    // Programs that still run would keep the temporary folder from being deleted.
    await everything;
    throw error;
  }

  // Steps 3 to 5: collect the final settings, make them comparable, and compare.
  log("Comparing the final settings");
  const ignored = ignoreTest(config.ignore);
  const allFiles = [...new Set([...baseFiles, ...headFiles])];
  const lockfileOf = lockfileFinder(allFiles);
  const manifests = allFiles.filter((file) => path.posix.basename(file) === "package.json" && folders.includes(lockfileOf(file) ?? ""));
  const [packages] = await Promise.all([
    packageChanges(roots.base, headRoot, manifests),
    ...used.map(async ({ plugin, changedConfigFiles, label }, i) => {
      const lists = await Promise.all([plugin.targets(roots.base, common), headTargets[i]!]);
      const { pairs, unread } = await readBoth(plugin, roots, lists.flat());
      const changes = compare(pairs, plugin.align?.bind(plugin))
        .filter((change) => !ignored(plugin.name, change.setting))
        .map((change): Change => ({ tool: plugin.name, label, ...change }));
      report.changes.push(...changes);
      const notices = (await plugin.notices?.(roots)) ?? [];
      report.tools.push({ name: plugin.name, checked: pairs.length, unread, changedConfigFiles, notices });
    }),
  ]);
  report.packages = packages;
  report.changes.sort(strictestFirst);
  report.tools.sort((a, b) => a.name.localeCompare(b.name));
  return { report, exitCode: exitCode(report, config) };
}

async function readBoth(plugin: ConfigPlugin, roots: Roots, targets: string[]): Promise<{ pairs: Pair[]; unread: ToolReport["unread"] }> {
  const pairs: Pair[] = [];
  const unread: ToolReport["unread"] = [];
  const cleaned = new Map<Settings, Settings>();
  const read = async (root: string, target: string): Promise<Pair["before"]> => {
    const settings = await plugin.resolve(root, target, roots);
    if (!settings) return null;
    const known = cleaned.get(settings) ?? normalize(settings, root);
    cleaned.set(settings, known);
    return known;
  };
  await Promise.all(
    [...new Set(targets)].sort().map(async (target) => {
      const [before, after] = await Promise.allSettled([read(roots.base, target), read(roots.head, target)]);
      if (before.status === "fulfilled" && after.status === "fulfilled") {
        // When the tool covers the target on neither side, nothing was checked.
        if (before.value || after.value) pairs.push({ target, before: before.value, after: after.value });
        return;
      }
      const problems = [
        ["before", before],
        ["after", after],
      ] as const;
      const texts = problems.flatMap(([side, result]) => (result.status === "rejected" ? [`${side}: ${shorten(result.reason, roots)}`] : []));
      unread.push({ target, problem: texts.join("; ") });
    }),
  );
  const byTarget = (a: { target: string }, b: { target: string }): number => (a.target < b.target ? -1 : 1);
  return { pairs: pairs.sort(byTarget), unread: unread.sort(byTarget) };
}

/** The folders are temporary, so they mean nothing to the reader. */
function shorten(error: unknown, roots: Roots): string {
  let text = error instanceof Error ? error.message : String(error);
  for (const root of [roots.base, roots.head]) {
    for (const form of [pathToFileURL(root).href, root, root.replaceAll("\\", "/")]) text = text.replaceAll(form, ".");
  }
  return text.replace(/\s+/g, " ").trim();
}

/** 1 for a change that must fail the check, 2 when a whole tool could not be checked, otherwise 0. */
export function exitCode(report: Report, { failOn }: Pick<Config, "failOn">): 0 | 1 | 2 {
  if (report.changes.some((change) => failOn.includes(change.label))) return 1;
  return report.tools.some((tool) => tool.unread.length && !tool.checked) ? 2 : 0;
}

async function loadPlugins(root: string, config: Config, temporary: string): Promise<ConfigPlugin[]> {
  const plugins = [eslint(temporary, config.eslint), typescript()];
  for (const name of config.plugins) {
    const file = name.startsWith(".") ? pathToFileURL(path.join(root, name)).href : import.meta.resolve(name, pathToFileURL(path.join(root, "x.js")).href);
    let loaded: { default?: ConfigPlugin | ConfigPlugin[] };
    try {
      loaded = (await import(file)) as typeof loaded;
    } catch (error) {
      throw new SetupError(`Plugin ${name} could not be loaded: ${(error as Error).message}`);
    }
    for (const plugin of [loaded.default].flat()) {
      if (!plugin?.name || !Array.isArray(plugin.configFiles) || !plugin.targets || !plugin.resolve) {
        throw new SetupError(`Plugin ${name} needs a default export with name, configFiles, targets and resolve`);
      }
      plugins.push(plugin);
    }
  }
  return plugins.filter((plugin) => !config.ignore.includes(`${plugin.name}:*`));
}
