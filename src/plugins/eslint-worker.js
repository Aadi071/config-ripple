// @ts-check
/**
 * Runs in its own process, in the folder of one ESLint config, with the project's own ESLint.
 * Uses the function behind `eslint --print-config`, so one process can answer for many files.
 * Usage: node eslint-worker.js <folder of ESLint> <input.json> <output.json>
 *
 * @typedef {object} WorkerOutput
 * @property {Record<string, number | null>} files File to a place in `configs`, or null when ESLint does not check it.
 * @property {Record<string, unknown>[]} configs
 * @property {Record<string, unknown[]>} defaults Default options that the rules themselves declare.
 * @property {number | undefined} latest The year that `ecmaVersion: "latest"` stands for in this ESLint.
 *
 * @typedef {{ meta?: { defaultOptions?: unknown[] } }} Rule
 * @typedef {{ plugins?: Record<string, { rules?: Record<string, Rule> }>, rules?: Record<string, unknown[]> }} Config
 */
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";

/**
 * Readable stand-in for values that JSON cannot hold, such as a parser without a name.
 * @param {unknown} value
 * @param {object[]} above
 * @returns {unknown}
 */
function describe(value, above = []) {
  if (typeof value === "function") return `[function ${value.name || "without a name"}]`;
  if (typeof value !== "object" || value === null) return value;
  if (above.includes(value)) return "[circular]";
  const inside = [...above, value];
  if (Array.isArray(value)) return value.map((item) => describe(item, inside));
  const { meta, name } = /** @type {{ meta?: { name?: string }, name?: string }} */ (value);
  if (Object.values(value).some((item) => typeof item === "function")) return meta?.name ?? name ?? "[object without a name]";
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, describe(item, inside)]));
}

/** @param {Config} config */
function print(config) {
  try {
    return JSON.parse(JSON.stringify(config));
  } catch {
    // ESLint refuses to print some parsers and processors. The rules can still be compared.
    const { plugins, ...rest } = config;
    return JSON.parse(JSON.stringify(describe({ ...rest, plugins: Object.keys(plugins ?? {}) })));
  }
}

/** Split a rule name the way ESLint does. @param {string} id @returns {[plugin: string, rule: string]} */
function splitRule(id) {
  const slash = id.startsWith("@") ? id.lastIndexOf("/") : id.indexOf("/");
  return slash < 0 ? ["@", id] : [id.slice(0, slash), id.slice(slash + 1)];
}

/** ESLint gets this from its own parser, which pnpm only shows to ESLint itself. */
function latestYear() {
  try {
    const version = createRequire(`${realpathSync(home)}/package.json`)("espree").latestEcmaVersion;
    return version < 2015 ? version + 2009 : version;
  } catch {
    return undefined;
  }
}

const [home = "", input = "", output = ""] = process.argv.slice(2);
const { ESLint } = createRequire(input)(home);
const latest = latestYear();
const eslint = new ESLint({ cwd: process.cwd() });
/** @type {WorkerOutput} */
const result = { files: {}, configs: [], defaults: {}, latest };
/** @type {Map<Config, number>} */
const seen = new Map();

for (const file of /** @type {string[]} */ (JSON.parse(readFileSync(input, "utf8")))) {
  /** @type {Config | undefined} */
  const config = await eslint.calculateConfigForFile(file);
  if (!config) {
    result.files[file] = null;
    continue;
  }
  let at = seen.get(config);
  if (at === undefined) {
    at = result.configs.push(print(config)) - 1;
    seen.set(config, at);
    for (const id of Object.keys(config.rules ?? {})) {
      const [plugin, name] = splitRule(id);
      const options = config.plugins?.[plugin]?.rules?.[name]?.meta?.defaultOptions;
      if (options?.length) result.defaults[id] = options;
    }
  }
  result.files[file] = at;
}
writeFileSync(output, JSON.stringify(result));
// Some configs leave timers or watchers open.
process.exit(0);
