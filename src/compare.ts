import { sorted, same } from "./normalize.js";
import { APPLIES, LABELS, type Change, type ConfigPlugin, type Settings } from "./types.js";

export interface Pair {
  target: string;
  before: Settings | null;
  after: Settings | null;
}

export type Difference = Omit<Change, "label" | "tool">;

/** Find what differs between the two sides. Targets with an equal difference share one entry. */
export function compare(pairs: Pair[], align?: ConfigPlugin["align"]): Difference[] {
  const found = new Map<string, Difference>();
  const entry = (setting: string, before: unknown, after: unknown): Difference => {
    const key = JSON.stringify(sorted([setting, before, after]));
    let difference = found.get(key);
    if (!difference) {
      difference = { setting, ...(before !== undefined && { before }), ...(after !== undefined && { after }), targets: [] };
      found.set(key, difference);
    }
    return difference;
  };

  const differences = (before: Settings | null, after: Settings | null): Difference[] => {
    if (!before || !after) return before || after ? [entry(APPLIES, before !== null, after !== null)] : [];
    return [...new Set([...Object.keys(before), ...Object.keys(after)])].flatMap((setting) => {
      let [a, b] = [before[setting], after[setting]];
      if (same(a, b)) return [];
      if (align && a !== undefined && b !== undefined) [a, b] = align(setting, a, b);
      return same(a, b) ? [] : [entry(setting, a, b)];
    });
  };

  // Many files share the same settings object on each side, so compare every combination only once.
  const known = new Map<Settings | null, Map<Settings | null, Difference[]>>();
  for (const { target, before, after } of pairs) {
    const inner = known.get(before) ?? new Map<Settings | null, Difference[]>();
    known.set(before, inner);
    const list = inner.get(after) ?? differences(before, after);
    inner.set(after, list);
    for (const difference of list) difference.targets.push(target);
  }
  return [...found.values()];
}

const SEVERITIES = ["off", "warn", "error"];

/** The severity in a value such as `["error", { ... }]`, for tools that have one. */
export function severity(value: unknown): string | undefined {
  const first = Array.isArray(value) ? value[0] : undefined;
  return SEVERITIES.includes(first) ? (first as string) : undefined;
}

/** Hidden changes first, then the strictest new value, then the largest step, then the most files. */
export function strictestFirst(a: Change, b: Change): number {
  const level = (value: unknown): number => SEVERITIES.indexOf(severity(value) ?? "off");
  const rank = ({ setting, before, after }: Change): [now: number, step: number] =>
    setting === APPLIES ? [3, 0] : [level(after), Math.abs(level(after) - level(before))];
  const [x, y] = [rank(a), rank(b)];
  return (
    LABELS.indexOf(a.label) - LABELS.indexOf(b.label) ||
    a.tool.localeCompare(b.tool) ||
    y[0] - x[0] ||
    y[1] - x[1] ||
    b.targets.length - a.targets.length ||
    a.setting.localeCompare(b.setting)
  );
}
