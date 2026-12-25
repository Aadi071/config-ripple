import { readFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import path from "node:path";
import { isDependencyFile } from "./install.js";

export interface Related {
  files: Set<string>;
  /** False when a config may read local files in a way that cannot be followed. */
  complete: boolean;
}

const IMPORTS = /(?:\bfrom|\bimport|\brequire\s*\(|\brequire\.resolve\s*\(|\bimport\s*\()\s*(["'`])([^"'`\n$]+)\1/g;
/** An import with a computed name, or a file read directly. */
const UNKNOWN = /\b(?:import|require)\s*\(\s*(?!["'`][^"'`\n$]+["'`]\s*[),])|\breadFile(?:Sync)?\b|\breaddir(?:Sync)?\b/;
const EXTENDS = /"extends"\s*:\s*(\[[^\]]*\]|"[^"]*")/g;
const ENDINGS = ["", ".js", ".mjs", ".cjs", ".ts", ".mts", ".cts", ".json", "/index.js", "/index.mjs", "/index.cjs", "/index.ts"];

/**
 * Local files that decide the settings: the config files, and everything they import or extend.
 * That includes packages that live in the repo. When such a package is built first, all its files count.
 */
export function relatedFiles(root: string, start: string[], tracked: string[]): Related {
  const known = new Set(tracked);
  const files = new Set<string>();
  let complete = true;
  let local: Map<string, LocalPackage> | undefined;
  const queue = [...start];

  for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
    if (files.has(file) || isDependencyFile(file)) continue;
    files.add(file);
    let text: string;
    try {
      text = readFileSync(path.join(root, file), "utf8");
    } catch {
      continue;
    }
    const json = /\.json[c5]?$/.test(file);
    if (!json) text = text.replace(/^\s*(?:\/\/.*|\/?\*.*)$/gm, "");
    if (!json && UNKNOWN.test(text)) complete = false;
    const names = json
      ? [...text.matchAll(EXTENDS)].flatMap((match) => [...match[1]!.matchAll(/"([^"]+)"/g)].map((name) => name[1]!))
      : [...text.matchAll(IMPORTS)].map((match) => match[2]!);

    for (const name of names) {
      if (name.startsWith("#")) complete = false;
      else if (name.startsWith(".")) {
        const target = path.posix.join(path.posix.dirname(file), name);
        // TypeScript files may import "./rules.js" when the file is called rules.ts.
        const plain = target.replace(/\.([mc]?)js$/, ".$1ts");
        const found = [...ENDINGS.map((ending) => target + ending), plain].find((option) => known.has(option));
        if (found) queue.push(found);
        // A built file, made from sources that are not known here. A missing "extends" is an error in the tool itself.
        else if (!json) complete = false;
      } else if (!isBuiltin(name)) {
        local ??= localPackages(root, tracked);
        const parts = name.split("/");
        const id = parts.splice(0, name.startsWith("@") ? 2 : 1).join("/");
        const found = local.get(id);
        if (!found) continue;
        const entries = entryFiles(found, parts.join("/")).filter((entry) => known.has(entry));
        if (entries.length) queue.push(...entries);
        else if (found.folder === ".") complete = false;
        else for (const item of tracked) if (item.startsWith(`${found.folder}/`) && !isDependencyFile(item)) files.add(item);
      }
    }
  }
  return { files, complete };
}

interface LocalPackage {
  folder: string;
  main?: string;
  exports?: unknown;
}

function localPackages(root: string, tracked: string[]): Map<string, LocalPackage> {
  const packages = new Map<string, LocalPackage>();
  for (const file of tracked) {
    if (path.posix.basename(file) !== "package.json") continue;
    try {
      const { name, main, exports } = JSON.parse(readFileSync(path.join(root, file), "utf8")) as { name?: string } & LocalPackage;
      if (name) packages.set(name, { folder: path.posix.dirname(file), ...(main && { main }), exports });
    } catch {
      // Not a usable package, for example a broken file in a test folder.
    }
  }
  return packages;
}

/** Files that an import of this package can lead to. All conditions of "exports" count. */
function entryFiles({ folder, main, exports }: LocalPackage, inside: string): string[] {
  const strings = (value: unknown): string[] =>
    typeof value === "string" ? [value] : typeof value === "object" && value !== null ? Object.values(value).flatMap(strings) : [];
  let targets: string[];
  if (exports === undefined || exports === null) {
    const target = inside || main || "index.js";
    targets = ENDINGS.map((ending) => target + ending);
  } else {
    const byPath = typeof exports === "object" && Object.keys(exports).some((key) => key.startsWith("."));
    targets = strings(byPath ? (exports as Record<string, unknown>)[inside ? `./${inside}` : "."] : inside ? undefined : exports);
  }
  return targets.filter((target) => !/\.d\.[mc]?ts$/.test(target)).map((target) => path.posix.join(folder, target));
}
