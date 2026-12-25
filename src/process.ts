import { spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import path from "node:path";
import { SetupError } from "./types.js";

export interface Installed {
  version: string;
  home: string;
  bin: string;
}

/** Find a package the way Node does: in this folder's node_modules, then upwards. */
export function findInstalled(name: string, from: string): Installed | undefined {
  for (let dir = from; ; dir = path.dirname(dir)) {
    const home = path.join(dir, "node_modules", name);
    const manifest = path.join(home, "package.json");
    if (existsSync(manifest)) {
      const { version, bin } = JSON.parse(readFileSync(manifest, "utf8")) as {
        version: string;
        bin?: string | Record<string, string>;
      };
      const file = typeof bin === "string" ? bin : (bin?.[name] ?? Object.values(bin ?? {})[0] ?? "");
      return { version, home, bin: path.join(home, file) };
    }
    if (existsSync(path.join(dir, ".pnp.cjs"))) throw new SetupError("Yarn Plug'n'Play is not supported yet");
    if (path.dirname(dir) === dir) return undefined;
  }
}

/** Repo code runs in these processes, so they never get the token that can write comments. */
function safeEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, CI: "true", NO_COLOR: "1", FORCE_COLOR: "0" };
  for (const name of Object.keys(env)) {
    if (/^(GITHUB_TOKEN|GH_TOKEN|INPUT_.*|ACTIONS_.*TOKEN)$/i.test(name)) delete env[name];
  }
  return env;
}

const running = new Set<ReturnType<typeof spawn>>();

/** Stop every program that is still running, so that its folder can be deleted. */
export function stopAll(): void {
  for (const child of running) child.kill();
}

interface RunOptions {
  cwd: string;
  timeout?: number;
  shell?: boolean;
  env?: NodeJS.ProcessEnv;
}

export function run(command: string, args: string[], { cwd, timeout = 300_000, shell, env }: RunOptions): Promise<string> {
  return new Promise((resolve, reject) => {
    const options = { cwd, env: { ...safeEnv(), ...env }, stdio: ["ignore", "pipe", "pipe"] as ["ignore", "pipe", "pipe"], windowsHide: true };
    const child = shell ? spawn([command, ...args].join(" "), { ...options, shell }) : spawn(command, args, options);
    running.add(child);
    let stdout = "";
    let stderr = "";
    let late = false;
    const timer = setTimeout(() => {
      late = true;
      child.kill();
    }, timeout);
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    child.on("error", (error) => {
      clearTimeout(timer);
      running.delete(child);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      running.delete(child);
      if (late) reject(new Error(`gave no answer after ${timeout / 1000} seconds`));
      else if (code === 0) resolve(stdout);
      else reject(new Error(firstError(stderr) || firstError(stdout) || `exited with code ${code}`));
    });
  });
}

/** Let only a few programs run at the same time, so that a large repo does not fill the memory. */
let free = Math.min(4, availableParallelism());
const waiting: (() => void)[] = [];

/** Run a Node program without a shell, so arguments are never interpreted. Long programs should go first. */
export async function runNode(file: string, args: string[], cwd: string, first = false): Promise<string> {
  if (free > 0) free--;
  else await new Promise<void>((resolve) => (first ? waiting.unshift(resolve) : waiting.push(resolve)));
  try {
    return await run(process.execPath, [file, ...args], { cwd });
  } finally {
    const next = waiting.shift();
    if (next) next();
    else free++;
  }
}

/**
 * Delete a temporary folder. On Windows, a large install can take longer to delete than to compare,
 * so another program does it after this one ends. CI may stop that program, so there it is done at once.
 */
export function deleteFolder(folder: string): void {
  const options = { recursive: true, force: true, maxRetries: 10, retryDelay: 200 };
  if (process.env.CI) return rmSync(folder, options);
  const code = `require("node:fs").rmSync(process.argv[1], ${JSON.stringify(options)})`;
  spawn(process.execPath, ["-e", code, folder], { cwd: tmpdir(), detached: true, stdio: "ignore", windowsHide: true })
    .on("error", () => rmSync(folder, options))
    .unref();
}

function firstError(output: string): string {
  const lines = output.split("\n").map((line) => line.trim()).filter(Boolean);
  const at = Math.max(0, lines.findIndex((line) => /error/i.test(line) && !/^\W|^npm error (code|A complete log)/.test(line)));
  // "Build failed with 1 error:" says nothing without the line after it.
  const text = lines[at]?.endsWith(":") ? lines.slice(at, at + 2).join(" ") : (lines[at] ?? "");
  return text.slice(0, 300);
}
