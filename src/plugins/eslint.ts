import { existsSync, readdirSync } from "node:fs";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { severity } from "../compare.js";
import { findInstalled, runNode } from "../process.js";
import { same } from "../normalize.js";
import { SetupError, type ConfigPlugin, type Roots, type Settings } from "../types.js";
import type { WorkerOutput } from "./eslint-worker.js";

const WORKER = fileURLToPath(new URL("./eslint-worker.js", import.meta.url));
const CONFIG = /^eslint\.config\.[mc]?[jt]s$/;
const OLD_CONFIG = /^\.eslintrc(\.\w+)?$/;
const CODE = /\.[mc]?[jt]sx?$/;
/** Never linted, so not worth asking about. ESLint decides about everything else. */
const NEVER_LINTED = /\.(png|jpe?g|gif|webp|avif|ico|svg|woff2?|ttf|eot|otf|mp[34]|webm|pdf|zip|t?gz|snap|lock|map|wasm|txt|patch)$/i;
const MAX_GROUPS = 40;

type Defaults = Record<string, unknown[]>;
type Answer = { settings: Settings | null } | { error: Error };

/** What ESLint said about the files on one side. */
interface Side {
  answers: Map<string, Answer>;
  defaults: Defaults;
  versions: Set<string>;
  /** What `ecmaVersion: "latest"` stands for. */
  latest: unknown[];
  /** Groups of files, one for each folder and extension. */
  groups: number;
}

/** `temporary` is a folder that the caller deletes, also when the check is stopped halfway. */
export function eslint(temporary: string, { sampleFiles }: { sampleFiles?: string[] } = {}): ConfigPlugin {
  const sides = new Map<string, Side>();
  const reprinted = new Set<string>();
  let missing: string[] = [];
  let roots: Roots | undefined;

  const side = (root: string | undefined): Side => {
    let found = sides.get(root ?? "");
    if (!found) sides.set(root ?? "", (found = { answers: new Map(), defaults: {}, versions: new Set(), latest: ["latest"], groups: 0 }));
    return found;
  };

  const read = async (root: string, files: string[]): Promise<void> => {
    const { answers, defaults, versions, latest } = side(root);
    const folders = new Map<string, string[]>();
    const folderOf = configFolders(root);
    for (const file of files) {
      const { folder, old } = folderOf(path.posix.dirname(file));
      if (folder !== undefined) folders.set(folder, [...(folders.get(folder) ?? []), file]);
      else answers.set(file, old ? { error: new SetupError(`${old} is the old ESLint config format, which is not supported`) } : { settings: null });
    }
    await Promise.all(
      [...folders].map(async ([folder, group]) => {
        try {
          const output = await ask(path.join(root, folder), group.map((file) => path.join(root, file)), versions, temporary);
          const configs = output.configs.map(flatten);
          Object.assign(defaults, output.defaults);
          latest.push(output.latest);
          for (const file of group) {
            const at = output.files[path.join(root, file)];
            answers.set(file, { settings: at === null || at === undefined ? null : configs[at]! });
          }
        } catch (error) {
          for (const file of group) answers.set(file, { error: error as Error });
        }
      }),
    );
  };

  return {
    name: "eslint",
    configFiles: ["**/eslint.config.{js,mjs,cjs,ts,mts,cts}"],

    async targets(root, files) {
      if (sampleFiles) {
        const known = new Set(files);
        const chosen = sampleFiles.filter((file) => known.has(file));
        missing = sampleFiles.filter((file) => !known.has(file));
        // All at once, because each call to ESLint has to load the config again.
        await read(root, chosen);
        return chosen;
      }
      const { answers } = side(root);
      const candidates = files.filter((file) => !NEVER_LINTED.test(file));
      await read(root, candidates);
      const samples = new Map<string, string>();
      for (const file of candidates) {
        const answer = answers.get(file)!;
        // When a config cannot be read, its code files stand for it, so that the problem is reported.
        if ("error" in answer ? !CODE.test(file) : !answer.settings) continue;
        const group = `${path.posix.dirname(file)}|${path.posix.extname(file)}`;
        if (!samples.has(group)) samples.set(group, file);
      }
      side(root).groups = samples.size;
      return [...samples.values()].slice(0, MAX_GROUPS);
    },

    async resolve(root, target, both) {
      roots = both;
      const { answers } = side(root);
      if (!answers.has(target)) await read(root, [target]);
      const answer = answers.get(target)!;
      if ("error" in answer) throw answer.error;
      return answer.settings;
    },

    /** Newer versions also print default options. Fill them in on both sides before comparing. */
    align(setting, before, after) {
      // "latest" is the default, and newer versions print the year it stands for.
      if (setting === "languageOptions.ecmaVersion" && side(roots?.base).latest.includes(before) && side(roots?.head).latest.includes(after)) {
        return ["latest", "latest"];
      }
      if (!severity(before) || !severity(after)) return [before, after];
      const filled: [unknown[], unknown[]] = [
        fill(before as unknown[], side(roots?.head).defaults[setting]),
        fill(after as unknown[], side(roots?.base).defaults[setting]),
      ];
      if (same(...filled)) reprinted.add(setting);
      return filled;
    },

    async notices({ base, head }) {
      const notices: string[] = [];
      const [before, after] = [side(base), side(head)];
      const major = (versions: Set<string>): string => [...new Set([...versions].map((version) => version.split(".")[0]))].sort().join();
      if (before.versions.size && after.versions.size && major(before.versions) !== major(after.versions)) {
        notices.push(
          `ESLint has a new major version: ${[...before.versions].join(", ")} to ${[...after.versions].join(", ")}. ` +
            "Rules may behave differently even when their settings are the same.",
        );
      }
      const groups = Math.max(before.groups, after.groups);
      if (groups > MAX_GROUPS) {
        notices.push(
          `Only a sample was checked: one file from each of ${MAX_GROUPS} groups, out of ${groups} groups of files with the same folder and extension. ` +
            'Set "eslint.sampleFiles" to choose the files.',
        );
      }
      if (missing.length) notices.push(`"eslint.sampleFiles" names files that do not exist in both versions: ${missing.join(", ")}.`);
      if (reprinted.size) {
        notices.push(
          `${reprinted.size} ${reprinted.size === 1 ? "rule prints its" : "rules print their"} default options in only one of the two versions. ` +
            "This is not a change of settings.",
        );
      }
      return notices;
    },
  };
}

async function ask(folder: string, files: string[], versions: Set<string>, temporary: string): Promise<WorkerOutput> {
  const installed = findInstalled("eslint", folder);
  if (!installed) throw new SetupError("ESLint is not installed. Install the dependencies first");
  if (Number.parseInt(installed.version) < 9) throw new SetupError(`needs ESLint 9 or newer, found ${installed.version}`);
  versions.add(installed.version);
  // Files, because a config may print text of its own.
  const exchange = await mkdtemp(path.join(temporary, "eslint-"));
  const [input, output] = [path.join(exchange, "input.json"), path.join(exchange, "output.json")];
  await writeFile(input, JSON.stringify(files));
  await runNode(WORKER, [installed.home, input, output], folder, true);
  return JSON.parse(await readFile(output, "utf8")) as WorkerOutput;
}

/** Find the folder of the config that covers a folder: the nearest one upwards. */
function configFolders(root: string): (dir: string) => { folder?: string; old?: string } {
  const known = new Map<string, { folder?: string; old?: string }>();
  const find = (dir: string): { folder?: string; old?: string } => {
    let found = known.get(dir);
    if (found) return found;
    const full = path.join(root, dir);
    const names = existsSync(full) ? readdirSync(full) : [];
    const above = dir === "." ? {} : find(path.posix.dirname(dir));
    if (names.some((name) => CONFIG.test(name))) found = { folder: dir };
    else {
      const old = names.find((name) => OLD_CONFIG.test(name));
      found = above.folder === undefined && old ? { old: path.posix.join(dir, old) } : above;
    }
    known.set(dir, found);
    return found;
  };
  return find;
}

const WORDS = ["off", "warn", "error"];
const word = (value: unknown): unknown => (typeof value === "number" ? (WORDS[value] ?? value) : value);

/** `espree@11.2.0` becomes `espree`, so that an upgrade alone is not a change of settings. */
const withoutVersion = (value: unknown): unknown => {
  if (typeof value === "string") return value.replace(/^(@?[^@\s]+)@\d+\.\d+\.\d+\S*$/, "$1");
  if (Array.isArray(value)) return value.map(withoutVersion);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, withoutVersion(item)]));
};

function globalAccess(value: unknown): unknown {
  if (value === true || value === "true" || value === "writeable" || value === "writable") return "writable";
  if (value === false || value === null || value === "false" || value === "readable" || value === "readonly") return "readonly";
  return value;
}

/**
 * Turn ESLint's answer into one flat list of settings. Rules keep their own name.
 * Rules that are off are left out, because that is the same as not being set.
 * Plugins are left out, because without a rule they change nothing.
 */
function flatten(config: Record<string, unknown>): Settings {
  const { rules, plugins: _plugins, languageOptions, settings, linterOptions, ...rest } = config;
  const flat: Settings = {};
  const group = (value: unknown): [string, unknown][] => Object.entries((value ?? {}) as object);
  for (const [name, value] of group(rules)) {
    const [level, ...options] = [value].flat() as unknown[];
    if (word(level) !== "off") flat[name] = [word(level), ...options];
  }
  for (const [name, value] of group(rest)) flat[name] = withoutVersion(value);
  for (const [name, value] of group(settings)) flat[`settings.${name}`] = value;
  for (const [name, value] of group(linterOptions)) {
    flat[`linterOptions.${name}`] = name.startsWith("reportUnused") ? word(Number(value)) : value;
  }
  for (const [name, value] of group(languageOptions)) {
    if (name === "globals") {
      for (const [global, access] of group(value)) if (access !== "off") flat[`globals.${global}`] = globalAccess(access);
    } else if (name === "parserOptions") {
      for (const [option, item] of group(value)) flat[`parserOptions.${option}`] = withoutVersion(item);
    } else flat[`languageOptions.${name}`] = withoutVersion(value);
  }
  // Only newer versions print the default language, and a copy of the source type.
  if (flat.language === "@/js") delete flat.language;
  if (flat["parserOptions.sourceType"] === flat["languageOptions.sourceType"]) delete flat["parserOptions.sourceType"];
  return flat;
}

/** Add default options the way ESLint does. */
function fill([level, ...options]: unknown[], defaults: unknown[] = []): unknown[] {
  return [level, ...defaults.map((value, i) => merge(value, options[i])), ...options.slice(defaults.length)];
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function merge(first: unknown, second: unknown): unknown {
  if (second === undefined) return first;
  if (!isObject(first) || !isObject(second)) return second;
  const result = { ...first, ...second };
  for (const key of Object.keys(first)) if (key in second) result[key] = merge(first[key], second[key]);
  return result;
}
