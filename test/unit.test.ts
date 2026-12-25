import { mkdirSync, symlinkSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, test } from "vitest";
import { compare, strictestFirst } from "../src/compare.js";
import { ignoreTest, parseConfig } from "../src/config.js";
import { isDependencyFile, lockfileFolders, packageChanges } from "../src/install.js";
import { normalize } from "../src/normalize.js";
import { relatedFiles } from "../src/related.js";
import { markdown, text } from "../src/report.js";
import { exitCode } from "../src/run.js";
import type { Change, Report } from "../src/types.js";
import { temporaryFolder, write, type Files } from "./fixture.js";

const change = (setting: string, before: unknown, after: unknown, more: Partial<Change> = {}): Change => ({ tool: "eslint", label: "hidden", targets: ["a.js"], setting, before, after, ...more });
const report = (changes: Change[], more: Partial<Report> = {}): Report => ({
  base: "0123456789abcdef",
  head: "working folder",
  compared: true,
  tools: [{ name: "eslint", checked: 3, unread: [], changedConfigFiles: [], notices: [] }],
  changes,
  packages: [],
  ...more,
});

describe("compare", () => {
  test("targets with an equal change share one entry, whatever the order of keys", () => {
    const [a, b] = [{ rule: ["error", { x: 1, y: 2 }] }, { rule: ["error", { y: 2, x: 1 }] }];
    expect(compare([{ target: "1", before: a, after: {} }, { target: "2", before: b, after: {} }, { target: "3", before: a, after: b }])).toEqual([
      { setting: "rule", before: ["error", { x: 1, y: 2 }], targets: ["1", "2"] },
    ]);
  });

  test("the strictest change comes first", () => {
    const names = [change("d", undefined, "x"), change("c", ["error"], undefined), change("b", ["off"], ["warn"]), change("e", ["warn"], ["error"], { label: "possibly-intended" }), change("a", ["warn"], ["error"])]
      .sort(strictestFirst)
      .map(({ setting }) => setting);
    expect(names).toEqual(["a", "b", "c", "d", "e"]);
  });
});

test("normalize removes the folder, in every form, and the version in pnpm's folder names", () => {
  const root = path.resolve("some.folder");
  const resolver = path.join(root, "node_modules/.pnpm/@x+y@1.2.3_z@1.0.0/node_modules/@x/y/index.js");
  const stored = (folder: string): string => path.join(root, "node_modules", folder, "a.js");
  const settings = { b: [resolver, pathToFileURL(root).href, `${root}-other`], a: { [root.replaceAll("\\", "/")]: 1 } };
  const result = normalize(settings, root);
  expect(result).toEqual({ a: { "<root>": 1 }, b: ["<root>/node_modules/@x/y/index.js", "<root>", `${root}-other`] });
  expect(Object.keys(result)).toEqual(["a", "b"]);
  expect(normalize({ bun: stored(".bun/@x+y@1.2.3+759ce506b1ed1a42/node_modules/@x/y") }, root)).toEqual({ bun: "<root>/node_modules/@x/y/a.js" });
  for (const name of ["@x-y-npm-1.2.3-c8e5f9bf73", "@x-y-npm-2.0.0-rc.1-0a1b2c3d4e", "@x-y-virtual-d41c4bf42e"]) {
    expect(normalize({ yarn: stored(`.store/${name}/package`) }, root)).toEqual({ yarn: "<root>/node_modules/.store/@x-y/package/a.js" });
  }
});

describe("config", () => {
  test.for<[unknown, string]>([
    [[], "config must be an object"],
    [{ failon: [] }, "unknown key: failon"],
    [{ failOn: ["all"] }, "unknown value: all"],
    [{ failOn: "hidden" }, "failOn must be a list"],
    [{ ignore: ["max-len"] }, 'must look like "eslint:max-len"'],
    [{ eslint: { sampleFiles: [1] } }, "eslint.sampleFiles[0]"],
  ])("%j is refused", ([data, message]) => {
    expect(() => parseConfig(data)).toThrow(message);
  });

  test("ignore entries match whole names, with * for any text", () => {
    const ignored = ignoreTest(["eslint:max-len", "eslint:@stylistic/*"]);
    expect([ignored("eslint", "max-len"), ignored("eslint", "@stylistic/semi"), ignored("eslint", "max-lens"), ignored("typescript", "max-len")]).toEqual([true, true, false, false]);
  });
});

describe("related files", () => {
  const follow = (files: Files, start = ["eslint.config.js"]) => {
    const dir = temporaryFolder();
    write(dir, files);
    const { files: found, complete } = relatedFiles(dir, start, Object.keys(files));
    return { found: [...found].sort(), complete };
  };

  test("follows imports, also without an extension or with the one that TypeScript wants", () => {
    const files = { "eslint.config.ts": 'import a from "./a.js"; const b = require("./b"); await import("./c/index.mjs");', "a.ts": 'export * from "./d.json"', "b.cjs": "", "c/index.mjs": "", "d.json": "", "e.js": "" };
    expect(follow(files, ["eslint.config.ts"])).toEqual({ found: ["a.ts", "b.cjs", "c/index.mjs", "d.json", "eslint.config.ts"], complete: true });
  });

  test("follows one or more extends, with comments in the file", () => {
    const files = { "tsconfig.json": '{ // see "extends"\n "extends": ["./x.json", "@me/ts/base.json"], }', "x.json": '{ "extends": "./y" }', "y.json": "{}", "libs/ts/package.json": { name: "@me/ts" }, "libs/ts/base.json": "{}" };
    expect(follow(files, ["tsconfig.json"]).found).toEqual(["libs/ts/base.json", "tsconfig.json", "x.json", "y.json"]);
  });

  test("follows the file that a local package exports, or all its files when that one is built", () => {
    const lint = (exports: unknown): Files => ({ "eslint.config.js": 'import "@me/lint/rules";', "lint/package.json": { name: "@me/lint", exports }, "lint/rules.js": 'import "./more.js"', "lint/rules.d.ts": "", "lint/more.js": "", "lint/other.js": "" });
    expect(follow(lint({ "./rules": { types: "./rules.d.ts", default: "./rules.js" } }))).toEqual({ found: ["eslint.config.js", "lint/more.js", "lint/rules.js"], complete: true });
    expect(follow(lint({ "./rules": { types: "./rules.d.ts", default: "./dist/rules.js" } })).found).toEqual(["eslint.config.js", "lint/more.js", "lint/other.js", "lint/rules.d.ts", "lint/rules.js"]);
  });

  test("source files that a config only names are not followed", () => {
    expect(follow({ "eslint.config.js": 'export default [{ files: ["./src/a.js"] }]; // from "./b.js"', "src/a.js": "", "b.js": "" }).found).not.toContain("src/a.js");
  });

  test.for(["await import(name)", 'readFileSync("x.json")', 'import x from "#lint"', "require(`./${x}`)", 'import x from "./dist/built.js"'])("knows that it cannot follow: %s", (line) => {
    expect(follow({ "eslint.config.js": line }).complete).toBe(false);
  });
});

describe("packages", () => {
  test("lockfiles are found upwards", () => {
    const tracked = ["package-lock.json", "app/pnpm-lock.yaml", "docs/readme.md"];
    expect(lockfileFolders(["app/web/tsconfig.json", "docs/tsconfig.json"], tracked)).toEqual(["app", "."]);
    expect(lockfileFolders(["docs/tsconfig.json"], [])).toEqual([]);
    expect(["a/yarn.lock", "package.json", "b.json"].map(isDependencyFile)).toEqual([true, true, false]);
  });

  const installedIn = (files: Files, links: Record<string, string> = {}): string => {
    const dir = temporaryFolder();
    write(dir, Object.fromEntries(Object.entries(files).map(([name, version]) => [`${name}/package.json`, typeof version === "string" ? { version } : version])));
    for (const [link, target] of Object.entries(links)) {
      mkdirSync(path.dirname(path.join(dir, link)), { recursive: true });
      symlinkSync(path.join(dir, target), path.join(dir, link), "junction");
    }
    return dir;
  };

  test("reads the versions that npm installed", async () => {
    const base = installedIn({ "node_modules/a": "1.0.0", "node_modules/a/node_modules/@s/b": "1.0.0", "node_modules/same": "3.0.0" });
    const head = installedIn({ ".": { devDependencies: { "@s/b": "2" } }, "node_modules/a": "1.1.0", "node_modules/@s/b": "2.0.0", "node_modules/same": "3.0.0" });
    expect(await packageChanges(base, head, ["package.json"])).toEqual([
      { name: "@s/b", before: ["1.0.0"], after: ["2.0.0"], direct: true },
      { name: "a", before: ["1.0.0"], after: ["1.1.0"], direct: false },
    ]);
  });

  test.for([
    ["pnpm", ".pnpm/a@1.0.0/node_modules/a", ".pnpm/a@1.0.0/node_modules/@s/b", ".pnpm/@s+b@2.0.0/node_modules/@s/b"],
    ["Bun", ".bun/a@1.0.0/node_modules/a", ".bun/a@1.0.0/node_modules/@s/b", ".bun/@s+b@2.0.0+759ce506b1ed1a42/node_modules/@s/b"],
    ["Yarn", ".store/a-npm-1.0.0-c8e5f9bf73/package", ".store/a-npm-1.0.0-c8e5f9bf73/node_modules/@s/b", ".store/@s-b-virtual-d41c4bf42e/package"],
  ] as const)("follows the links that %s makes, and leaves out versions that are no longer used", async ([, a, dependency, b]) => {
    const old = b.replace("2.0.0", "1.0.0").replace("d41c4bf42e", "0a1b2c3d4e");
    const store = { [`node_modules/${a}`]: "1.0.0", [`node_modules/${old}`]: "1.0.0", "packages/web": { name: "web", version: "5.0.0" } };
    // Only the package in packages/web uses "a". The root links to that package.
    const links = { "packages/web/node_modules/a": `node_modules/${a}`, "node_modules/web": "packages/web" };
    const base = installedIn(store, { ...links, [`node_modules/${dependency}`]: `node_modules/${old}` });
    const head = installedIn({ ...store, [`node_modules/${b}`]: "2.0.0" }, { ...links, [`node_modules/${dependency}`]: `node_modules/${b}` });
    const manifests = ["package.json", "packages/web/package.json"];
    expect(await packageChanges(base, head, manifests)).toEqual([{ name: "@s/b", before: ["1.0.0"], after: ["2.0.0"], direct: false }]);
    expect(await packageChanges(installedIn({}), head, manifests)).toEqual([
      { name: "@s/b", before: [], after: ["2.0.0"], direct: false },
      { name: "a", before: [], after: ["1.0.0"], direct: false },
    ]);
  });
});

describe("report", () => {
  test("a rule that is not set reads as off, and other settings as not set", () => {
    const output = text(report([change("no-var", undefined, ["error", { a: 1 }]), change("globals.x", undefined, "readonly")]));
    expect(output).toContain('no-var: off → error {"a":1}');
    expect(output).toContain("globals.x: not set → readonly");
    expect(output).toContain("2 settings changed: 2 hidden.");
  });

  test("a comment starts sentences with a capital, but keeps the spelling of file names", () => {
    const hidden = report([change("no-var", undefined, ["error"])]);
    expect(markdown(hidden)).toContain("\nNo ESLint config file in this repo changed.");
    const intended = report([change("no-var", undefined, ["error"], { label: "possibly-intended" })]);
    intended.tools[0]!.changedConfigFiles = ["eslint.config.js"];
    expect(markdown(intended)).toMatch(/\neslint.*config.*js.* changed too\.\n/);
  });

  test("two long values are cut where they differ, and the kinds of files are named", () => {
    const names = Array.from({ length: 60 }, (_, i) => `name${i}`);
    const output = markdown(report([change("sort", ["error", names], ["error", names.with(50, "other")], { targets: ["a.md", "b/c.vue"] })]));
    expect(output).toMatch(/`\.\.\.[^|]*"name50"[^|]*` \| `\.\.\.[^|]*"other"[^|]*` \| 2: `\.md, \.vue` \|/);
  });

  test("text from the repo cannot add markup to a comment", () => {
    const output = markdown(report([change("a|b`c` @someone\n# title", ["warn"], ["error"], { targets: ["x`](http://example.com).js"] })]));
    expect(output).toContain("| `` a\\|b`c` @someone # title `` |");
    expect(output).toContain("`` x`](http://example.com).js ``");
  });

  test("long lists are folded, and a comment stays below GitHub's limit", () => {
    const many = Array.from({ length: 30 }, (_, i) => change(`rule-${i}`, ["error", { max: 1 }], ["error", { max: 2 }]));
    expect(markdown(report(many))).toContain("<summary>10 more</summary>");
    const short = markdown(report(many), 1000);
    expect(short.length).toBeLessThan(1000);
    expect(short).toContain("30 settings changed");
  });

  test("five or more equal changes for the same files become one entry, and no setting is lost", () => {
    const off = Array.from({ length: 12 }, (_, i) => change(`off-${i}`, i ? ["error"] : ["error", { a: 1 }], undefined));
    const globals = Array.from({ length: 5 }, (_, i) => change(`globals.g${i}`, undefined, "readonly"));
    const all = report([...off, ...globals]);
    const output = text(all);
    expect(output).toContain("  12 rules: error (some with options) → off\n    1 file: a.js\n    off-0, off-1,");
    expect(output).toContain("off-9 and 2 more, see --verbose\n");
    expect(output).toContain("  5 settings: not set → readonly\n    1 file: a.js\n    globals.g0, globals.g1, globals.g2, globals.g3, globals.g4\n");
    expect(output).toContain("17 settings changed: 17 hidden.");
    for (const { setting } of all.changes) {
      expect(text(all, true)).toContain(`\n  ${setting}: `);
      expect(markdown(all)).toContain(`\`${setting}\``);
    }
    expect(markdown(all)).toContain("| 12 rules | `error (some with options)` | `off` | `a.js` |");
  });

  test("changes that differ in files, direction or options keep their own entry", () => {
    const four = (name: string, before: unknown, after: unknown, more: Partial<Change> = {}) => Array.from({ length: 4 }, (_, i) => change(`${name}-${i}`, before, after, more));
    const separate = [
      ...four("off", ["error"], undefined),
      ...four("other-file", ["error"], undefined, { targets: ["b.js"] }),
      ...four("was-warn", ["warn"], undefined),
      ...four("on", undefined, ["error"]),
      ...Array.from({ length: 6 }, (_, i) => change(`options-${i}`, ["error", { max: 1 }], ["error", { max: 2 }])),
      ...Array.from({ length: 6 }, (_, i) => change(`stricter-${i}`, ["warn", { max: 1 }], ["error", { max: 2 }])),
    ];
    for (const { setting } of separate) expect(text(report(separate))).toContain(`\n  ${setting}: `);
    expect(text(report(separate))).toContain('options-0: error {"max":1} → error {"max":2}');
  });

  test("a check with gaps never reads as a clean result", () => {
    const tools = [{ name: "eslint", checked: 0, unread: [{ target: "a.js", problem: "before: broken" }], changedConfigFiles: [], notices: [] }];
    const gaps = report([], { tools });
    expect(text(gaps)).toContain("1 item could not be checked");
    expect(exitCode(gaps, { failOn: ["hidden"] })).toBe(2);
    expect(exitCode({ ...gaps, changes: [change("x", 1, 2)] }, { failOn: ["hidden"] })).toBe(1);
  });
});
