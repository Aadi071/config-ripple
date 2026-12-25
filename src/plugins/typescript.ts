import path from "node:path";
import { findInstalled, runNode, type Installed } from "../process.js";
import { SetupError, type ConfigPlugin, type Roots, type Settings } from "../types.js";

type Side = keyof Roots;
type Answer = { settings: Settings } | { error: Error };

export function typescript(): ConfigPlugin {
  const answers = new Map<string, Promise<Record<Side, Answer>>>();
  const versions = new Set<string>();
  const mixed: string[] = [];

  const compiler = (root: string, target: string): Installed => {
    const found = findInstalled("typescript", path.dirname(path.join(root, target)));
    if (!found) throw new SetupError("TypeScript is not installed. Install the dependencies first");
    return found;
  };

  const show = async (root: string, target: string, tool: Installed): Promise<Answer> => {
    try {
      return { settings: flatten(JSON.parse(await runNode(tool.bin, ["-p", target, "--showConfig"], root)) as Printed) };
    } catch (error) {
      return { error: error as Error };
    }
  };

  /**
   * Versions differ in how they print the same config: version 5 adds the options that "strict" implies.
   * So one compiler prints both sides. That is the new one, unless it no longer knows an old option.
   */
  const both = async (target: string, roots: Roots): Promise<Record<Side, Answer>> => {
    const [before, after] = [compiler(roots.base, target), compiler(roots.head, target)];
    if (before.version !== after.version) versions.add(`${before.version} to ${after.version}`);
    const print = async (tool: Installed): Promise<Record<Side, Answer>> => {
      const [base, head] = await Promise.all([show(roots.base, target, tool), show(roots.head, target, tool)]);
      return { base, head };
    };
    const first = await print(after);
    if (before.version === after.version || !("error" in first.base)) return first;
    const second = await print(before);
    if (!("error" in second.base) && !("error" in second.head)) return second;
    if ("error" in second.base || "error" in first.head) return { base: second.base, head: first.head };
    mixed.push(target);
    return { base: second.base, head: first.head };
  };

  return {
    name: "typescript",
    configFiles: ["**/tsconfig*.json"],

    targets: async (_root, files) => files.filter((file) => /(^|\/)tsconfig[^/]*\.json$/.test(file)),

    async resolve(root, target, roots) {
      let answer = answers.get(target);
      if (!answer) answers.set(target, (answer = both(target, roots)));
      const side = (await answer)[root === roots.base ? "base" : "head"];
      if ("error" in side) throw side.error;
      return side.settings;
    },

    async notices() {
      const notices: string[] = [];
      if (versions.size) {
        notices.push(
          `TypeScript changed from ${[...versions].join(", and from ")}. Built-in defaults may also have changed and are not checked.`,
        );
      }
      if (mixed.length) {
        notices.push(
          `No single TypeScript version can read both sides of ${mixed.join(", ")}. Options that "strict" implies may show up as changes there.`,
        );
      }
      return notices;
    },
  };
}

interface Printed {
  compilerOptions?: Settings;
  files?: string[];
  [key: string]: unknown;
}

/** Each compiler option becomes its own setting. The list of files is left out. */
function flatten({ compilerOptions, files: _files, ...rest }: Printed): Settings {
  return { ...rest, ...compilerOptions };
}
