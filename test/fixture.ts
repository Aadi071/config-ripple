import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { afterAll } from "vitest";
import { check, type Options } from "../src/run.js";
import type { Change, Report } from "../src/types.js";

const created: string[] = [];

afterAll(() => {
  for (const dir of created) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

export function temporaryFolder(): string {
  mkdirSync(tmpdir(), { recursive: true });
  const dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), "repo-")));
  created.push(dir);
  return dir;
}

export type Content = string | object | null;
export type Files = Record<string, Content>;

/** A package to install, as { "package.json": ..., "index.js": ... }. */
export type Package = { version: string; files: Files; scripts?: Record<string, string> };
export type Packages = Record<string, Package>;

const asText = (content: string | object): string => (typeof content === "string" ? content : JSON.stringify(content, null, 2));

export function write(dir: string, files: Files): void {
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(dir, name);
    if (content === null) rmSync(file, { recursive: true });
    else {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, asText(content));
    }
  }
}

export const git = (dir: string, ...args: string[]): string =>
  execFileSync("git", ["-c", "core.autocrlf=false", "-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], {
    cwd: dir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

export function commit(dir: string, message: string): string {
  git(dir, "add", "-A");
  git(dir, "commit", "--quiet", "--allow-empty", "-m", message);
  return git(dir, "rev-parse", "HEAD");
}

export const manifest = (name: string, { version, files, scripts }: Package): object => ({
  name,
  version,
  type: "module",
  ...(scripts && { scripts }),
  ...(files["package.json"] as object | undefined),
});

/** The smallest tar file that npm accepts, so that fixtures install without a network. */
export function pack(name: string, content: Package): Buffer {
  const blocks: Buffer[] = [];
  for (const [file, value] of Object.entries({ ...content.files, "package.json": manifest(name, content) })) {
    const data = Buffer.from(asText(value as string | object));
    const header = Buffer.alloc(512);
    header.write(`package/${file}`, 0);
    header.write("0000644\0", 100);
    header.write("0000000\0", 108);
    header.write("0000000\0", 116);
    header.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124);
    header.write("00000000000\0", 136);
    header.write("        ", 148);
    header.write("0", 156);
    header.write("ustar\0" + "00", 257);
    header.write(`${header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, "0")}\0 `, 148);
    blocks.push(header, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
}

/** Put packages in the repo's package.json and lockfile, and install them, as a real upgrade does. */
export function use(dir: string, packages: Packages): void {
  const dependencies: Record<string, string> = {};
  const locked: Record<string, object> = {};
  rmSync(path.join(dir, "node_modules"), { recursive: true, force: true });
  mkdirSync(path.join(dir, "node_modules"));
  for (const [name, content] of Object.entries(packages)) {
    const file = `vendor/${name.replace("/", "-")}-${content.version}.tgz`;
    const data = pack(name, content);
    mkdirSync(path.join(dir, "vendor"), { recursive: true });
    writeFileSync(path.join(dir, file), data);
    dependencies[name] = `file:${file}`;
    locked[`node_modules/${name}`] = {
      version: content.version,
      resolved: `file:${file}`,
      integrity: `sha512-${createHash("sha512").update(data).digest("base64")}`,
      dev: true,
      ...(content.scripts && { hasInstallScript: true }),
    };
    write(path.join(dir, "node_modules", name), { ...content.files, "package.json": manifest(name, content) });
  }
  const root = { name: "fixture", version: "1.0.0", devDependencies: dependencies };
  write(dir, {
    "package.json": { ...root, private: true, type: "module" },
    "package-lock.json": { name: "fixture", version: "1.0.0", lockfileVersion: 3, requires: true, packages: { "": root, ...locked } },
  });
}

export interface Version {
  files?: Files;
  packages?: Packages;
}

/** A repo with the first version on `main`, and the second one in the working folder on `change`. */
export function repo(before: Version, after: Version = {}): string {
  const dir = temporaryFolder();
  git(dir, "init", "--quiet", "-b", "main");
  use(dir, before.packages ?? {});
  write(dir, { ".gitignore": "node_modules\n", ...before.files });
  commit(dir, "before");
  git(dir, "checkout", "--quiet", "-b", "change");
  if (after.packages) use(dir, after.packages);
  write(dir, after.files ?? {});
  commit(dir, "after");
  return dir;
}

export interface Outcome {
  report: Report;
  exitCode: number;
  dir: string;
  /** Changes as short lines, for example `hidden eslint no-var: undefined -> ["error"]`. */
  changes: string[];
  /** Progress messages. An install leaves one. */
  log: string[];
}

export const brief = ({ label, tool, setting, before, after }: Change): string =>
  `${label} ${tool} ${setting}: ${JSON.stringify(before)} -> ${JSON.stringify(after)}`;

export async function run(dir: string, options: Partial<Options> = { base: "main" }): Promise<Outcome> {
  const log: string[] = [];
  const { report, exitCode } = await check({ dir, log: (message) => log.push(message), ...options });
  return { report, exitCode, dir, changes: report.changes.map(brief), log };
}

export const compareVersions = (before: Version, after: Version): Promise<Outcome> => run(repo(before, after));

const CLI = path.resolve(import.meta.dirname, "../dist/cli.js");

/** Run the real command. `stopAt` presses Ctrl+C as soon as that text appears in the progress messages. */
export function cli(args: string[], cwd: string, env: NodeJS.ProcessEnv = {}, stopAt?: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd, env: { ...process.env, ...env } });
    let [stdout, stderr] = ["", ""];
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
      if (stopAt && stderr.includes(stopAt)) child.kill("SIGINT");
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

export const readText = (file: string): string => readFileSync(file, "utf8");

/** An ESLint preset with these rules. */
export const preset = (version: string, rules: object, more: object = {}): Package => ({
  version,
  files: { "index.js": `export default [{ rules: ${JSON.stringify(rules)}, ...${JSON.stringify(more)} }];\n` },
});

export const usePreset = 'import acme from "eslint-config-acme";\nexport default [...acme];\n';
