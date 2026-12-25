import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { LABELS, SetupError, type Label } from "./types.js";

export const CONFIG_NAME = "config-ripple.config.json";

export interface Config {
  failOn: Label[];
  ignore: string[];
  plugins: string[];
  eslint: { sampleFiles?: string[] };
}

export function loadConfig(root: string, file?: string): Config {
  const full = path.resolve(root, file ?? CONFIG_NAME);
  if (!existsSync(full)) {
    if (file) throw new SetupError(`Config file not found: ${file}`);
    return parseConfig({});
  }
  let data: unknown;
  try {
    data = JSON.parse(readFileSync(full, "utf8").replace(/^\uFEFF/, ""));
  } catch (error) {
    throw new SetupError(`${path.basename(full)} is not valid JSON: ${(error as Error).message}`);
  }
  return parseConfig(data);
}

export function parseConfig(data: unknown): Config {
  const top = object(data, "config");
  onlyKeys(top, ["$schema", "failOn", "ignore", "plugins", "eslint"], "config");
  const eslint = object(top.eslint ?? {}, "eslint");
  onlyKeys(eslint, ["sampleFiles"], "eslint");

  const failOn = texts(top.failOn, "failOn").map((value) => {
    if (!LABELS.includes(value as Label)) {
      throw new SetupError(`failOn has an unknown value: ${value}. Use ${LABELS.join(" or ")}`);
    }
    return value as Label;
  });
  const ignore = texts(top.ignore, "ignore");
  for (const entry of ignore) {
    if (!/^[^:]+:./.test(entry)) throw new SetupError(`ignore entry "${entry}" must look like "eslint:max-len"`);
  }
  const sampleFiles = texts(eslint.sampleFiles, "eslint.sampleFiles");
  return {
    failOn,
    ignore,
    plugins: texts(top.plugins, "plugins"),
    eslint: sampleFiles.length ? { sampleFiles } : {},
  };
}

/** Turn `ignore` entries into a test. `*` stands for any text. */
export function ignoreTest(entries: string[]): (tool: string, setting: string) => boolean {
  const patterns = entries.map(
    (entry) => new RegExp(`^${entry.split("*").map((part) => part.replace(/[\\^$.|?+()[\]{}]/g, "\\$&")).join(".*")}$`),
  );
  return (tool, setting) => patterns.some((pattern) => pattern.test(`${tool}:${setting}`));
}

function object(value: unknown, at: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new SetupError(`${at} must be an object`);
  }
  return value as Record<string, unknown>;
}

function texts(value: unknown, at: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new SetupError(`${at} must be a list`);
  for (const [i, item] of value.entries()) {
    if (typeof item !== "string" || !item.trim()) throw new SetupError(`${at}[${i}] must be a non-empty string`);
  }
  return value as string[];
}

function onlyKeys(value: Record<string, unknown>, allowed: string[], at: string): void {
  const unknown = Object.keys(value).filter((key) => !allowed.includes(key));
  if (unknown.length) throw new SetupError(`${at} has an unknown key: ${unknown.join(", ")}`);
}
