/** Final settings of one tool for one target. Each key is one setting. */
export type Settings = Record<string, unknown>;

/** The two folders that are compared. */
export interface Roots {
  base: string;
  head: string;
}

export interface ConfigPlugin {
  name: string;
  /** Glob patterns for the files in the user's repo that control this tool. */
  configFiles: string[];
  /**
   * What to ask about, such as sample files, relative to `root`. Called once per side.
   * For the head side that is while the base is still being installed.
   * `files` holds the tracked files that exist on both sides, with forward slashes.
   */
  targets(root: string, files: string[]): Promise<string[]>;
  /** Final settings for one target, or null when the tool does not apply to it. Throw if they cannot be read. */
  resolve(root: string, target: string, roots: Roots): Promise<Settings | null>;
  /** Make two different values comparable, for when versions of the tool print the same setting differently. */
  align?(setting: string, before: unknown, after: unknown): [before: unknown, after: unknown];
  /** Things the reader must know, such as limits. Called last. */
  notices?(roots: Roots): Promise<string[]>;
}

export type Label = "hidden" | "possibly-intended";
export const LABELS: readonly Label[] = ["hidden", "possibly-intended"];

/** Stands for the tool covering a target at all. Its values are true and false. */
export const APPLIES = "applies";

/** One difference, with every target that has it. A missing `before` or `after` means "not set". */
export interface Change {
  tool: string;
  setting: string;
  before?: unknown;
  after?: unknown;
  label: Label;
  targets: string[];
}

export interface Unread {
  target: string;
  problem: string;
}

export interface ToolReport {
  name: string;
  /** Targets read on both sides. */
  checked: number;
  /** Targets that could not be read on one side or both. They are never counted as unchanged. */
  unread: Unread[];
  /** Config files of this tool that changed. When there are any, changes are "possibly-intended". */
  changedConfigFiles: string[];
  notices: string[];
}

export interface PackageChange {
  name: string;
  before: string[];
  after: string[];
  /** Named in a package.json of the repo. */
  direct: boolean;
}

export interface Report {
  base: string;
  head: string;
  /** False when nothing relevant changed, so nothing was installed or compared. */
  compared: boolean;
  tools: ToolReport[];
  changes: Change[];
  packages: PackageChange[];
}

/** A problem the user can fix. Shown without a stack trace. */
export class SetupError extends Error {}
