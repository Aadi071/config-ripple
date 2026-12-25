import { isDeepStrictEqual } from "node:util";
import { pathToFileURL } from "node:url";
import type { Settings } from "./types.js";

export const same = isDeepStrictEqual;

/** Sort keys at every level, so that order never counts as a change. */
export function sorted<T>(value: T): T {
  if (Array.isArray(value)) return value.map(sorted) as T;
  if (typeof value !== "object" || value === null) return value;
  const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return Object.fromEntries(entries.map(([key, item]) => [key, sorted(item)])) as T;
}

const escape = (text: string): string => text.replace(/[\\^$.|?*+()[\]{}]/g, "\\$&");

/** Make settings from two folders comparable: replace the folder itself, and sort the keys. */
export function normalize(settings: Settings, root: string): Settings {
  const forms = [pathToFileURL(root).href, root, root.replaceAll("\\", "/")];
  const pattern = new RegExp(`(?:${forms.map(escape).join("|")})(?=$|[\\\\/])`, process.platform === "win32" ? "gi" : "g");
  const text = (value: string): string => {
    const cleaned = value.replace(pattern, "<root>");
    if (cleaned === value) return value;
    return (
      cleaned
        .replaceAll("\\", "/")
        // pnpm, Bun and Yarn can put the version of a package in a folder name.
        .replace(/\/node_modules\/\.(?:pnpm|bun)\/[^/]+(?=\/node_modules\/)/g, "")
        .replace(/(\/node_modules\/\.store\/[^/]+?)-(?:npm-[^/]+|virtual)-[0-9a-f]+(?=\/)/g, "$1")
        // ESLint adds the time of the file to the address of its config.
        .replace(/\?mtime=\d+/g, "")
    );
  };
  const walk = (value: unknown): unknown => {
    if (typeof value === "string") return text(value);
    if (Array.isArray(value)) return value.map(walk);
    if (typeof value !== "object" || value === null) return value;
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [text(key), walk(item)]));
  };
  return sorted(walk(settings) as Settings);
}
