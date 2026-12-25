import path from "node:path";
import { severity } from "./compare.js";
import { APPLIES, LABELS, type Change, type Label, type PackageChange, type Report, type ToolReport } from "./types.js";

export const FORMATS = ["text", "json", "markdown", "github"] as const;
export type Format = (typeof FORMATS)[number];

const NAMES: Record<string, string> = { eslint: "ESLint", typescript: "TypeScript" };
const nameOf = (tool: string): string => NAMES[tool] ?? tool;

const TITLES: Record<Label, string> = { hidden: "Hidden", "possibly-intended": "Possibly intended" };

const count = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

/** One line that says what was found, without claiming more than was checked. */
export function headline(report: Report): string {
  if (!report.compared) return "Nothing to check: no lockfile, package.json or known config file changed.";
  if (!report.tools.length) return "Nothing to check: this repo has no config file that config-ripple knows.";
  const unread = report.tools.reduce((sum, tool) => sum + tool.unread.length, 0);
  const missing = unread ? ` ${count(unread, "item")} could not be checked.` : "";
  if (!report.tools.some((tool) => tool.checked)) return `No settings could be compared.${missing}`;
  if (!report.changes.length) return `No changes in the final settings that were checked.${missing}`;
  const parts = LABELS.map((label) => [label, report.changes.filter((change) => change.label === label).length] as const)
    .filter(([, n]) => n)
    .map(([label, n]) => `${n} ${TITLES[label].toLowerCase()}`);
  return `${count(report.changes.length, "setting")} changed: ${parts.join(", ")}.${missing}`;
}

function explain(label: Label, tool: ToolReport): string {
  if (label === "hidden") return `no ${nameOf(tool.name)} config file in this repo changed`;
  const files = tool.changedConfigFiles;
  if (!files.length) return "a config reads files in a way that could not be followed";
  return `${files.slice(0, 3).join(", ")}${files.length > 3 ? ` and ${files.length - 3} more` : ""} changed too`;
}

/** Short text for a value. A setting that is missing on a tool with severities is off. */
function show(value: unknown, other: unknown): string {
  if (value === undefined) return severity(other) ? "off" : "not set";
  const level = severity(value);
  if (!level) return typeof value === "string" ? value : JSON.stringify(value);
  return [level, ...(value as unknown[]).slice(1).map((option) => JSON.stringify(option))].join(" ");
}

/** Shorten two long values so that the part where they differ stays visible. */
function clip(a: string, b: string, length: number): [string, string] {
  let start = 0;
  while (start < a.length && a[start] === b[start]) start++;
  const from = Math.max(a.length, b.length) > length ? Math.max(0, start - 40) : 0;
  const cut = (value: string): string => {
    const part = value.length > length ? value.slice(from, from + length) : value;
    return value.length > length ? `${from ? "..." : ""}${part}${from + length < value.length ? "..." : ""}` : part;
  };
  return [cut(a), cut(b)];
}

const covers = (change: Change, tool: ToolReport): string =>
  change.targets.length === tool.checked && tool.checked > 1 ? `all ${tool.checked}` : String(change.targets.length);

/** The kinds of files, for example ".md, .vue". */
function kinds(files: string[]): string {
  const all = [...new Set(files.map((file) => path.posix.extname(file) || path.posix.basename(file)))].sort();
  return some(all, 3);
}

function describe(change: Change, length: number): { setting: string; before: string; after: string } {
  if (change.setting === APPLIES) {
    const word = (value: unknown): string => (value ? "checked" : "not checked");
    return { setting: `(${nameOf(change.tool)} covers the file)`, before: word(change.before), after: word(change.after) };
  }
  const [before, after] = clip(show(change.before, change.after), show(change.after, change.before), length);
  return { setting: change.setting, before, after };
}

/** This many equal changes for the same files become one entry. */
const GROUP = 5;
const NAMED = 10;
const OPTIONS = " (some with options)";

/** What a change has in common with others. A rule whose options changed is never grouped, because the options matter. */
function direction({ setting, before, after }: Change): string | undefined {
  if (setting === APPLIES) return undefined;
  const [from, to] = [severity(before) ?? "off", severity(after) ?? "off"];
  if (from === "off" && to === "off") return JSON.stringify([before, after]);
  const options = (value: unknown): string => JSON.stringify((value as unknown[]).slice(1));
  if (from === to || (from !== "off" && to !== "off" && options(before) !== options(after))) return undefined;
  return `${from} ${to}`;
}

/** Put equal changes for the same files together, where the first of them stands. */
function grouped(changes: Change[]): Change[][] {
  const groups = new Map<unknown, Change[]>();
  for (const change of changes) {
    const kind = direction(change);
    const key = kind === undefined ? change : JSON.stringify([kind, change.targets]);
    groups.set(key, [...(groups.get(key) ?? []), change]);
  }
  const large = new Map([...groups.values()].filter((group) => group.length >= GROUP).map((group) => [group[0]!, group]));
  const inside = new Set([...large.values()].flat());
  return changes.flatMap((change) => (large.has(change) ? [large.get(change)!] : inside.has(change) ? [] : [[change]]));
}

/** One entry for a group. Options differ from rule to rule, so it only says that there are some. */
function describeGroup(group: Change[]): { setting: string; before: string; after: string } {
  const { before, after } = group[0]!;
  const rules = Boolean(severity(before) ?? severity(after));
  const side = (key: "before" | "after", other: unknown): string => {
    const level = severity(group[0]![key]);
    if (!level) return show(group[0]![key], other);
    return group.some((change) => (change[key] as unknown[]).length > 1) ? level + OPTIONS : level;
  };
  return { setting: `${group.length} ${rules ? "rules" : "settings"}`, before: side("before", after), after: side("after", before) };
}

const unit = (tool: string): string => (tool === "typescript" ? "config" : "file");

/** How much was looked at, so that nobody reads more into the result. */
const coverage = (tool: ToolReport): string => `${nameOf(tool.name)}: ${count(tool.checked, unit(tool.name))} checked on both sides`;

const versionText = ({ before, after }: PackageChange): string => `${before.join(", ") || "not installed"} → ${after.join(", ") || "not installed"}`;

/** Changes of one tool with one label, in the order of the report. */
function sections(report: Report): { label: Label; tool: ToolReport; changes: Change[] }[] {
  return LABELS.flatMap((label) =>
    report.tools.map((tool) => ({ label, tool, changes: report.changes.filter((c) => c.label === label && c.tool === tool.name) })),
  ).filter((section) => section.changes.length);
}

/** Targets that failed for the same reason are listed once. */
function problems(tool: ToolReport): [problem: string, targets: string[]][] {
  const groups = new Map<string, string[]>();
  for (const { target, problem } of tool.unread) {
    const key = problem.replaceAll(target, "<file>");
    groups.set(key, [...(groups.get(key) ?? []), target]);
  }
  return [...groups];
}

const some = (items: string[], limit: number): string =>
  items.slice(0, limit).join(", ") + (items.length > limit ? ` and ${items.length - limit} more` : "");

export function text(report: Report, verbose = false): string {
  const lines: string[] = [];
  const limit = verbose ? Infinity : 3;
  for (const tool of report.tools) for (const notice of tool.notices) lines.push(`Note: ${notice}`);
  if (lines.length) lines.push("");
  for (const { label, tool, changes } of sections(report)) {
    lines.push(`${TITLES[label]}, ${nameOf(tool.name)} (${changes.length}): ${explain(label, tool)}`);
    for (const group of verbose ? changes.map((change) => [change]) : grouped(changes)) {
      const change = group[0]!;
      const { setting, before, after } = group.length > 1 ? describeGroup(group) : describe(change, verbose ? Infinity : 100);
      const where = covers(change, tool);
      lines.push(`  ${setting}: ${before} → ${after}`, `    ${where} ${unit(tool.name)}${where === "1" ? "" : "s"}: ${some(change.targets, limit)}`);
      if (group.length === 1) continue;
      const incomplete = group.length > NAMED || [before, after].some((value) => value.endsWith(OPTIONS));
      lines.push(`    ${some(group.map((item) => item.setting), NAMED)}${incomplete ? ", see --verbose" : ""}`);
    }
    lines.push("");
  }
  for (const tool of report.tools.filter((item) => item.unread.length)) {
    lines.push(`Not checked, ${nameOf(tool.name)} (${tool.unread.length})`);
    for (const [problem, targets] of problems(tool)) lines.push(`  ${problem}`, `    ${some(targets, limit)}`);
    lines.push("");
  }
  if (report.packages.length && (report.changes.length || verbose)) {
    const shown = verbose ? report.packages : report.packages.slice(0, 15);
    lines.push(`Packages that changed (${report.packages.length}). Any of them, or none, may be the cause.`);
    lines.push(...shown.map((item) => `  ${item.name}: ${versionText(item)}`));
    if (shown.length < report.packages.length) lines.push(`  and ${report.packages.length - shown.length} more, see --verbose`);
    lines.push("");
  }
  lines.push(...report.tools.map(coverage), headline(report));
  return lines.join("\n");
}

/** Text from the repo goes into code marks, so it cannot add links, mentions or markup to a comment. */
function code(value: string): string {
  const flat = value.replace(/\s+/g, " ").replaceAll("|", "\\|");
  const longest = Math.max(0, ...[...flat.matchAll(/`+/g)].map((match) => match[0].length));
  const fence = "`".repeat(longest + 1);
  const space = longest ? " " : "";
  return `${fence}${space}${flat || " "}${space}${fence}`;
}

const fold = (title: string, lines: string[]): string[] => ["<details>", `<summary>${title}</summary>`, "", ...lines, "", "</details>", ""];

const ROWS = 20;

/** A comment for the pull request. `limit` keeps it below the size that GitHub accepts. */
export function markdown(report: Report, limit = 60_000): string {
  const lines = ["### config-ripple", "", headline(report), ""];
  for (const tool of report.tools) for (const notice of tool.notices) lines.push(`> **Note:** ${plain(notice)}`, "");

  for (const { label, tool, changes } of sections(report)) {
    const why = explain(label, tool);
    // A file name at the start keeps its own spelling.
    const sentence = label !== "hidden" && tool.changedConfigFiles.length ? why : capital(why);
    lines.push(`#### ${TITLES[label]}: ${plain(nameOf(tool.name))} (${changes.length})`, "", `${plain(sentence)}.`, "");
    const head = [`| Setting | Before | After | ${capital(unit(tool.name))}s |`, "|---|---|---|---|"];
    const groups = grouped(changes);
    const rows = groups.map((group) => {
      const change = group[0]!;
      const { setting, before, after } = group.length > 1 ? describeGroup(group) : describe(change, 160);
      const files = covers(change, tool);
      const where = change.targets.length === 1 ? code(change.targets[0]!) : files.startsWith("all") ? files : `${files}: ${code(kinds(change.targets))}`;
      return `| ${group.length > 1 ? setting : code(setting)} | ${code(before)} | ${code(after)} | ${where} |`;
    });
    lines.push(...head, ...rows.slice(0, ROWS), "");
    if (rows.length > ROWS) lines.push(...fold(`${rows.length - ROWS} more`, [...head, ...rows.slice(ROWS)]));
    for (const group of groups.filter((item) => item.length > 1)) {
      const { setting, before, after } = describeGroup(group);
      lines.push(...fold(`The ${setting}: ${plain(before)} → ${plain(after)}`, [group.map((change) => code(change.setting)).join(", ")]));
    }
  }

  for (const tool of report.tools.filter((item) => item.unread.length)) {
    const rows = problems(tool).map(([problem, targets]) => `- ${targets.slice(0, 5).map(code).join(", ")}${targets.length > 5 ? ` and ${targets.length - 5} more` : ""}: ${code(problem)}`);
    lines.push(...fold(`Not checked: ${count(tool.unread.length, `${nameOf(tool.name)} ${unit(tool.name)}`)}`, rows));
  }
  if (report.packages.length && report.changes.length) {
    const rows = report.packages.slice(0, 100).map((item) => `| ${code(item.name)} | ${code(versionText(item))} |`);
    if (report.packages.length > 100) rows.push(`| and ${report.packages.length - 100} more | |`);
    lines.push(
      ...fold(`${count(report.packages.length, "package")} changed`, ["Any of them, or none, may be the cause.", "", "| Package | Versions |", "|---|---|", ...rows]),
    );
  }
  if (report.tools.length) lines.push(`<sub>${plain(report.tools.map(coverage).join(". "))}. Compared with ${report.base.slice(0, 9)}.</sub>`);

  const full = lines.join("\n");
  if (full.length <= limit) return full;
  // Cutting inside a table or a fold would break the page, so give the short version.
  return [...lines.slice(0, 3), "", "The full list is too long for a comment. It is in the log of this job."].join("\n");
}

const capital = (value: string): string => value.charAt(0).toUpperCase() + value.slice(1);

/** Escape text that is not in code marks. */
const plain = (value: string): string => value.replace(/[\\`*_[\]<>|#@]/g, (sign) => (sign === "@" ? "@\u200b" : `\\${sign}`));
