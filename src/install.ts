import { existsSync, readFileSync, type Dirent } from "node:fs";
import { readFile, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { run } from "./process.js";
import { SetupError, type PackageChange } from "./types.js";

const LOCKFILES: Record<string, "npm" | "pnpm" | "yarn" | "bun"> = {
  "package-lock.json": "npm",
  "npm-shrinkwrap.json": "npm",
  "pnpm-lock.yaml": "pnpm",
  "yarn.lock": "yarn",
  "bun.lock": "bun",
  "bun.lockb": "bun",
};

export const isDependencyFile = (file: string): boolean => {
  const name = path.posix.basename(file);
  return name === "package.json" || name in LOCKFILES;
};

/** Find the folder of the lockfile that covers a file: the nearest one upwards. */
export function lockfileFinder(tracked: string[]): (file: string) => string | undefined {
  const folders = new Set(tracked.filter((file) => path.posix.basename(file) in LOCKFILES).map((file) => path.posix.dirname(file)));
  return (file) => {
    for (let dir = path.posix.dirname(file); ; dir = path.posix.dirname(dir)) {
      if (folders.has(dir)) return dir;
      if (dir === ".") return undefined;
    }
  };
}

/** The folders whose lockfiles cover these files. */
export function lockfileFolders(files: string[], tracked: string[]): string[] {
  const folders = files.map(lockfileFinder(tracked)).filter((folder) => folder !== undefined);
  return [...new Set(folders)];
}

/** With Plug'n'Play there is no node_modules, and tools only start through Yarn. */
export function refusePlugAndPlay(dir: string): void {
  if (!existsSync(path.join(dir, ".pnp.cjs"))) return;
  throw new SetupError(`Yarn Plug'n'Play is not supported. Both versions need "nodeLinker: node-modules" in .yarnrc.yml`);
}

/** Install exactly what the lockfile says, without running any install script. */
export async function install(root: string, folder: string): Promise<void> {
  const dir = path.join(root, folder);
  const lockfile = Object.keys(LOCKFILES).find((name) => existsSync(path.join(dir, name)))!;
  const manager = LOCKFILES[lockfile]!;
  const modernYarn = manager === "yarn" && /^__metadata:/m.test(readFileSync(path.join(dir, lockfile), "utf8"));
  const args = {
    npm: ["ci", "--ignore-scripts", "--no-audit", "--no-fund", "--prefer-offline"],
    pnpm: ["install", "--frozen-lockfile", "--ignore-scripts", "--prefer-offline"],
    yarn: modernYarn
      ? ["install", "--immutable", "--mode=skip-build"]
      : ["install", "--frozen-lockfile", "--ignore-scripts", "--non-interactive", "--prefer-offline"],
    bun: ["install", "--frozen-lockfile", "--ignore-scripts"],
  }[manager];
  try {
    // Package managers are .cmd files on Windows, which only a shell can start. The arguments are fixed text.
    await run(manager, args, {
      cwd: dir,
      timeout: 600_000,
      shell: process.platform === "win32",
      env: { NoDefaultCurrentDirectoryInExePath: "1", YARN_ENABLE_SCRIPTS: "false" },
    });
  } catch (error) {
    const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
    const reason = missing ? `${manager} was not found on this machine` : (error as Error).message;
    const where = folder === "." ? "" : ` in ${folder}`;
    throw new SetupError(`The base version could not be installed${where} with ${manager}: ${reason}`);
  }
  refusePlugAndPlay(dir);
}

type Versions = Map<string, Set<string>>;

/** Compare the packages that are really installed for these package.json files, whichever package manager did it. */
export async function packageChanges(base: string, head: string, manifests: string[]): Promise<PackageChange[]> {
  const folders = manifests.map((file) => path.posix.dirname(file));
  const [before, after] = await Promise.all([installed(base, folders), installed(head, folders)]);
  const direct = new Set<string>();
  for (const file of manifests) {
    try {
      const manifest = JSON.parse(readFileSync(path.join(head, file), "utf8")) as Record<string, object | undefined>;
      for (const key of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
        for (const name of Object.keys(manifest[key] ?? {})) direct.add(name);
      }
    } catch {
      // A broken package.json in a test folder has no packages to name.
    }
  }
  const versions = (all: Versions, name: string): string[] => [...(all.get(name) ?? [])].sort();
  return [...new Set([...before.keys(), ...after.keys()])]
    .map((name) => ({ name, before: versions(before, name), after: versions(after, name), direct: direct.has(name) }))
    .filter((change) => change.before.join() !== change.after.join())
    .sort((a, b) => Number(b.direct) - Number(a.direct) || a.name.localeCompare(b.name));
}

/**
 * Follow the packages from each node_modules folder, as Node does. pnpm, Bun and Yarn can keep packages in a folder of
 * their own and link to them. That folder is not read directly, because it can still hold versions that are no longer used.
 */
async function installed(folder: string, places: string[]): Promise<Versions> {
  const root = await realpath(folder);
  const versions: Versions = new Map();
  const seen = new Set<string>();
  const isNew = (dir: string): boolean => !seen.has(dir) && Boolean(seen.add(dir));
  const visit = async (modules: string, scope = ""): Promise<void> => {
    if (!isNew(modules)) return;
    const entries: Dirent[] = await readdir(modules, { withFileTypes: true }).catch(() => []);
    await Promise.all(
      entries.map(async (entry) => {
        if (entry.name.startsWith(".")) return;
        let dir = path.join(modules, entry.name);
        if (entry.name.startsWith("@") && !scope) return visit(dir, `${entry.name}/`);
        const around: string[] = [];
        if (entry.isSymbolicLink()) {
          dir = await realpath(dir).catch(() => "");
          const inside = dir.startsWith(root + path.sep) ? dir.slice(root.length) : dir;
          const at = inside.lastIndexOf(`${path.sep}node_modules${path.sep}`);
          // Otherwise it is a package of the repo itself.
          if (at < 0) return;
          // Its dependencies are next to it (pnpm and Bun), or next to its folder (Yarn).
          around.push(dir.slice(0, dir.length - inside.length + at + "/node_modules".length), path.join(dir, "../node_modules"));
        }
        if (!isNew(dir)) return;
        try {
          const { version } = JSON.parse(await readFile(path.join(dir, "package.json"), "utf8")) as { version?: string };
          const name = scope + entry.name;
          if (version) versions.set(name, (versions.get(name) ?? new Set()).add(version));
        } catch {
          return;
        }
        await Promise.all([path.join(dir, "node_modules"), ...around].map((next) => visit(next)));
      }),
    );
  };
  await Promise.all(places.map((place) => visit(path.join(root, place, "node_modules"))));
  return versions;
}
