import { existsSync, readFileSync, type Dirent } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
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

/** The folders whose lockfiles cover these files: for each file, the nearest one upwards. */
export function lockfileFolders(files: string[], tracked: string[]): string[] {
  const folders = new Set(tracked.filter((file) => path.posix.basename(file) in LOCKFILES).map((file) => path.posix.dirname(file)));
  const used = new Set<string>();
  for (const file of files) {
    for (let dir = path.posix.dirname(file); ; dir = path.posix.dirname(dir)) {
      if (folders.has(dir)) used.add(dir);
      if (folders.has(dir) || dir === ".") break;
    }
  }
  return [...used];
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
}

type Versions = Map<string, Set<string>>;

/** Compare the packages that are really installed, so this works the same for every package manager. */
export async function packageChanges(base: string, head: string, folders: string[], manifests: string[]): Promise<PackageChange[]> {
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

async function installed(root: string, folders: string[]): Promise<Versions> {
  const versions: Versions = new Map();
  const add = (name: string, version: string): void => {
    versions.set(name, (versions.get(name) ?? new Set()).add(version));
  };
  const visit = async (modules: string, scope = ""): Promise<void> => {
    const entries: Dirent[] = await readdir(modules, { withFileTypes: true }).catch(() => []);
    await Promise.all(
      entries.map(async (entry) => {
        const dir = path.join(modules, entry.name);
        // Links lead to pnpm's own folder, which is read below, or to packages of the repo itself.
        if (!entry.isDirectory()) return;
        if (entry.name === ".pnpm") {
          for (const name of await readdir(dir)) {
            const match = /^((?:@[^+@]+\+)?[^@]+)@(\d[^_(]*)/.exec(name);
            if (match) add(match[1]!.replace("+", "/"), match[2]!);
          }
        } else if (entry.name.startsWith("@") && !scope) await visit(dir, `${entry.name}/`);
        else if (!entry.name.startsWith(".")) {
          try {
            const { version } = JSON.parse(await readFile(path.join(dir, "package.json"), "utf8")) as { version?: string };
            if (version) add(scope + entry.name, version);
          } catch {
            return;
          }
          await visit(path.join(dir, "node_modules"));
        }
      }),
    );
  };
  for (const folder of folders) await visit(path.join(root, folder, "node_modules"));
  return versions;
}
