import { mkdirSync, rmSync, symlinkSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Ajv } from "ajv";
import { describe, expect, test } from "vitest";
import { text } from "../src/report.js";
import { cli, commit, compareVersions, git, preset, readText, repo, run, usePreset, write, type Files, type Package } from "./fixture.js";

const code: Files = { "src/a.js": "export const a = 1;\n" };
const withPreset: Files = { ...code, "eslint.config.js": usePreset };
const strictBase = (strict: boolean): Package => ({ version: strict ? "1.0.0" : "2.0.0", files: { "tsconfig.json": { compilerOptions: { strict } } } });
const tsFiles: Files = { "src/a.ts": "export const a = 1;\n", "tsconfig.json": { extends: "@acme/tsconfig/tsconfig.json", include: ["src"] } };

describe("F1: skip quickly", () => {
  test("a docs-only change installs nothing", async () => {
    const dir = repo({ files: { ...withPreset, "README.md": "one" }, packages: { "eslint-config-acme": preset("1.0.0", { "no-var": "error" }) } }, { files: { "README.md": "two", "src/a.js": "export const a = 2;\n" } });
    rmSync(path.join(dir, "node_modules"), { recursive: true });
    const { report, exitCode, log } = await run(dir);
    expect(log).toEqual([]);
    expect(report.compared).toBe(false);
    expect(exitCode).toBe(0);
    expect(text(report)).toContain("Nothing to check");
  });
});

describe("F2: compare two references locally", () => {
  test("the command works without GitHub, and sees changes that are not committed", async () => {
    const dir = repo({ files: { ...code, "eslint.config.js": 'export default [{ rules: { "no-var": "warn" } }];' } });
    write(dir, { "eslint.config.js": 'export default [{ rules: { "no-var": "error" } }];' });
    const { code: exit, stdout, stderr } = await cli(["--base", "main"], dir);
    expect(stderr).toContain("Installing the base version");
    expect(stdout).toContain("no-var: warn → error");
    expect(exit).toBe(0);
  });

  test("--head checks another branch, and leaves the working folder alone", async () => {
    const dir = repo(
      { files: withPreset, packages: { "eslint-config-acme": preset("1.0.0", { "no-var": "warn" }) } },
      { packages: { "eslint-config-acme": preset("2.0.0", { "no-var": "error" }) } },
    );
    git(dir, "checkout", "--quiet", "main");
    const { changes } = await run(dir, { base: "main", head: "change" });
    expect(changes).toEqual(['hidden eslint no-var: ["warn"] -> ["error"]']);
  });

  test("newer commits on the base branch are not blamed on this branch", async () => {
    const dir = repo({ files: { ...code, "eslint.config.js": 'export default [{ rules: { "no-var": "warn" } }];' } }, { files: { "package.json": { name: "x", private: true, type: "module" } } });
    git(dir, "checkout", "--quiet", "main");
    write(dir, { "eslint.config.js": "export default [{ rules: {} }];" });
    commit(dir, "newer");
    git(dir, "checkout", "--quiet", "change");
    expect((await run(dir)).changes).toEqual([]);
  });
});

test("JSON output follows the schema", async () => {
  const dir = repo(
    { files: { ...withPreset, ...tsFiles }, packages: { "eslint-config-acme": preset("1.0.0", { "no-var": "warn" }), "@acme/tsconfig": strictBase(true) } },
    { files: { "bad/tsconfig.json": "{" }, packages: { "eslint-config-acme": preset("1.0.1", { "no-var": "error" }), "@acme/tsconfig": strictBase(false) } },
  );
  const { stdout } = await cli(["--base", "main", "--format", "json"], dir);
  const validate = new Ajv().compile(JSON.parse(readText(path.resolve(import.meta.dirname, "../schema/report.schema.json"))) as object);
  const report = JSON.parse(stdout) as object;
  expect(validate(report), JSON.stringify(validate.errors)).toBe(true);
  expect(report).toMatchObject({ compared: true, changes: [{ tool: "eslint" }, { tool: "typescript" }] });
});

test("markdown format prints only the comment Markdown", async () => {
  const dir = repo({ files: { ...code, "eslint.config.js": 'export default [{ rules: { "no-var": "warn" } }];' } });
  write(dir, { "eslint.config.js": 'export default [{ rules: { "no-var": "error" } }];' });
  const { code: exit, stdout } = await cli(["--base", "main", "--format", "markdown"], dir);
  expect(exit).toBe(0);
  expect(stdout).toMatch(/^### config-ripple\n/);
  expect(stdout).toContain("| `no-var` | `warn` | `error` |");
  expect(stdout).not.toContain("no-var: warn");
  const help = await cli(["--help"], dir);
  expect(help.stdout).toContain("text (default), json, markdown, or github");
});

describe("F3: ESLint rules", () => {
  test("added, removed and changed rules, with options", async () => {
    const { changes } = await compareVersions(
      { files: withPreset, packages: { "eslint-config-acme": preset("1.0.0", { "no-var": "warn", "max-len": ["error", { code: 80 }], "no-eval": "error", eqeqeq: "error" }) } },
      { packages: { "eslint-config-acme": preset("2.0.0", { "no-var": "error", "max-len": ["error", { code: 120 }], "no-alert": "warn", eqeqeq: "error" }) } },
    );
    expect(changes).toEqual([
      'hidden eslint no-var: ["warn"] -> ["error"]',
      'hidden eslint max-len: ["error",{"code":80}] -> ["error",{"code":120}]',
      'hidden eslint no-alert: undefined -> ["warn"]',
      'hidden eslint no-eval: ["error",{"allowIndirect":false}] -> undefined',
    ]);
  });

  test("other settings count too, and rules that are off do not", async () => {
    const { changes } = await compareVersions(
      { files: withPreset, packages: { "eslint-config-acme": preset("1.0.0", {}, { languageOptions: { globals: { a: "readonly" } } }) } },
      { packages: { "eslint-config-acme": preset("2.0.0", { "no-var": "off" }, { languageOptions: { globals: { a: false, b: true }, sourceType: "script" } }) } },
    );
    expect(changes.sort()).toEqual([
      'hidden eslint globals.b: undefined -> "writable"',
      'hidden eslint languageOptions.sourceType: "module" -> "script"',
    ]);
  });
});

describe("F4: TypeScript options", () => {
  test("finds a change in an inherited config", async () => {
    const { changes, report } = await compareVersions(
      { files: tsFiles, packages: { "@acme/tsconfig": strictBase(true) } },
      { packages: { "@acme/tsconfig": strictBase(false) } },
    );
    expect(changes).toEqual(["hidden typescript strict: true -> false"]);
    expect(report.packages).toEqual([{ name: "@acme/tsconfig", before: ["1.0.0"], after: ["2.0.0"], direct: true }]);
  });

  test("a new source file is not a change of settings", async () => {
    const { changes, report } = await compareVersions({ files: tsFiles, packages: { "@acme/tsconfig": strictBase(true) } }, { files: { "src/b.ts": "export {};\n", "package.json": { name: "x", private: true } } });
    expect(changes).toEqual([]);
    expect(report.tools[0]).toMatchObject({ name: "typescript", checked: 1, unread: [] });
  });
});

describe("F5: ignore order and format", () => {
  test("moving a config to a new file with equal results reports nothing", async () => {
    const { changes, report } = await compareVersions(
      { files: { ...code, "eslint.config.js": 'export default [{ rules: { "no-var": 2, "max-len": ["warn", { code: 80, tabWidth: 2 }] } }];' } },
      { files: { "eslint.config.js": null, "eslint.config.mjs": 'import rules from "./rules.mjs";\nexport default [{ rules }];', "rules.mjs": 'export default { "max-len": [1, { tabWidth: 2, code: 80 }], "no-var": "error" };' } },
    );
    expect(changes).toEqual([]);
    expect(report.tools[0]).toMatchObject({ name: "eslint", unread: [] });
    expect(text(report)).toContain("No changes in the final settings that were checked.");
  });

  test("the folder of the repo does not count as a setting", async () => {
    const { changes } = await compareVersions(
      { files: { ...code, "eslint.config.js": "export default [{ settings: { root: import.meta.dirname, url: import.meta.url, [import.meta.filename]: 1 } }];" } },
      { files: { "package.json": { name: "x", private: true, type: "module" } } },
    );
    expect(changes).toEqual([]);
  });
});

describe("F6: labels", () => {
  const rules = (level: string): string => `export default { "no-var": "${level}" };\n`;

  test("hidden: only a package changed", async () => {
    const { changes } = await compareVersions(
      { files: withPreset, packages: { "eslint-config-acme": preset("1.0.0", { "no-var": "warn" }) } },
      { packages: { "eslint-config-acme": preset("1.0.1", { "no-var": "error" }) } },
    );
    expect(changes).toEqual(['hidden eslint no-var: ["warn"] -> ["error"]']);
  });

  test.for<[string, Files, Files]>([
    ["the config itself", { "eslint.config.js": 'export default [{ rules: { "no-var": "warn" } }];' }, { "eslint.config.js": 'export default [{ rules: { "no-var": "error" } }];' }],
    ["a file that the config imports", { "eslint.config.js": 'import rules from "./lint/rules.js";\nexport default [{ rules }];', "lint/rules.js": rules("warn") }, { "lint/rules.js": rules("error") }],
    [
      "a file that the config reads in a way that cannot be followed",
      { "eslint.config.js": 'import { readFileSync } from "node:fs";\nexport default [{ rules: JSON.parse(readFileSync("lint.json", "utf8")) }];', "lint.json": { "no-var": "warn" } },
      { "lint.json": { "no-var": "error" }, "package.json": { name: "x", private: true, type: "module" } },
    ],
  ])("possibly intended: %s", async ([, before, after]) => {
    const { changes } = await compareVersions({ files: { ...code, ...before } }, { files: after });
    expect(changes).toEqual(['possibly-intended eslint no-var: ["warn"] -> ["error"]']);
  });

  test("possibly intended: a package that lives in this repo", async () => {
    const root = { name: "fixture", version: "1.0.0", workspaces: ["packages/*"] };
    const dir = repo({
      files: {
        ...code,
        "eslint.config.js": 'import rules from "@me/lint";\nexport default [{ rules }];',
        "packages/lint/package.json": { name: "@me/lint", version: "1.0.0", type: "module", main: "index.js" },
        "packages/lint/index.js": rules("warn"),
        "package.json": { ...root, type: "module" },
        "package-lock.json": {
          name: "fixture",
          version: "1.0.0",
          lockfileVersion: 3,
          packages: { "": root, "node_modules/@me/lint": { resolved: "packages/lint", link: true }, "packages/lint": { name: "@me/lint", version: "1.0.0" } },
        },
      },
    });
    mkdirSync(path.join(dir, "node_modules/@me"));
    symlinkSync(path.join(dir, "packages/lint"), path.join(dir, "node_modules/@me/lint"), "junction");
    write(dir, { "packages/lint/index.js": rules("error") });
    // Only that file changed, so this also shows that the check is not skipped.
    expect((await run(dir)).changes).toEqual(['possibly-intended eslint no-var: ["warn"] -> ["error"]']);
  });

  test("a tsconfig in the repo that others extend", async () => {
    const { changes } = await compareVersions(
      { files: { "src/a.ts": "export {};\n", "config/shared.json": { compilerOptions: { strict: true } }, "tsconfig.json": { extends: "./config/shared.json", include: ["src"] } } },
      { files: { "config/shared.json": { compilerOptions: {} } } },
    );
    expect(changes).toEqual(["possibly-intended typescript strict: true -> undefined"]);
  });
});

describe("F7: say how much was checked", () => {
  test("a capped sample is always mentioned", async () => {
    const files: Files = { "eslint.config.js": usePreset };
    for (let i = 0; i < 45; i++) files[`src/part${i}/index.js`] = "export {};\n";
    const { report } = await compareVersions(
      { files, packages: { "eslint-config-acme": preset("1.0.0", { "no-var": "warn" }) } },
      { packages: { "eslint-config-acme": preset("1.0.1", { "no-var": "error" }) } },
    );
    expect(report.tools[0]!.checked).toBe(40);
    // 45 folders, and the config file itself.
    expect(text(report)).toContain("one file from each of 40 groups, out of 46 groups");
    expect(text(report)).toContain("ESLint: 40 files checked on both sides");
  });
});

describe("F10: failure rules", () => {
  const versions = [
    { files: withPreset, packages: { "eslint-config-acme": preset("1.0.0", { "no-var": "warn", "no-eval": "error" }) } },
    { packages: { "eslint-config-acme": preset("1.0.1", { "no-var": "error", "no-eval": "error" }) } },
  ] as const;

  test.for<[object, number]>([
    [{ failOn: ["hidden"] }, 1],
    [{ failOn: ["possibly-intended"] }, 0],
    [{ failOn: ["hidden"], ignore: ["eslint:no-var"] }, 0],
    [{ failOn: ["hidden"], ignore: ["eslint:*"] }, 0],
  ])("%j returns exit code %i", async ([config, expected]) => {
    const dir = repo(versions[0], versions[1]);
    write(dir, { "config-ripple.config.json": config });
    expect((await run(dir)).exitCode).toBe(expected);
  });
});

describe("F11: plugins for more tools", () => {
  test("the sample Prettier plugin works", async () => {
    const plugin = path.resolve(import.meta.dirname, "../examples/prettier-plugin.mjs");
    const copy = `export { default } from ${JSON.stringify(pathToFileURL(plugin).href)};\n`;
    const { changes } = await compareVersions(
      { files: { ...code, ".prettierrc.json": { semi: true, tabWidth: 2 }, "prettier-plugin.mjs": copy, "config-ripple.config.json": { plugins: ["./prettier-plugin.mjs"] } } },
      { files: { ".prettierrc.json": { tabWidth: 4, semi: true } } },
    );
    expect(changes).toEqual(["possibly-intended prettier tabWidth: 2 -> 4"]);
  });

  test("the Stylelint example finds a hidden preset change only for covered stylesheets", async () => {
    const plugin = path.resolve(import.meta.dirname, "../examples/stylelint-plugin.mjs");
    const files = {
      "stylelint-plugin.mjs": `export { default } from ${JSON.stringify(pathToFileURL(plugin).href)};\n`,
      "config-ripple.config.json": { plugins: ["./stylelint-plugin.mjs"] },
      "src/.stylelintrc.json": { extends: "stylelint-config-acme" },
      "src/site.css": "",
      "outside.css": "",
      "unconfigured.css": "",
      "broken.css": "",
    };
    // A local dual package keeps the fixture offline and catches use of the deprecated CommonJS entry.
    const stylelint: Package = {
      version: "16.0.0",
      files: {
        "package.json": {
          exports: { ".": { import: { default: "./index.mjs" }, require: "./index.cjs" }, "./package.json": "./package.json" },
        },
        "index.cjs": 'throw new Error("Use the ES module");',
        "index.mjs": `import rules from "stylelint-config-acme";
          export default { async resolveConfig(file) {
            if (file.endsWith("outside.css")) return undefined;
            if (file.endsWith("unconfigured.css")) {
              throw Object.assign(new Error("No configuration provided for " + file), { name: "ConfigurationError" });
            }
            if (file.endsWith("broken.css")) throw Object.assign(new Error("Invalid config"), { name: "ConfigurationError" });
            return { rules };
          } };`,
      },
    };
    const packages = (version: string, rules: object) => ({
      stylelint,
      "stylelint-config-acme": { version, files: { "package.json": { exports: "./index.js" }, "index.js": `export default ${JSON.stringify(rules)};` } },
    });
    const { changes, report } = await compareVersions(
      { files, packages: packages("1.0.0", {}) },
      { packages: packages("2.0.0", { "block-no-empty": [true] }) },
    );
    expect(changes).toEqual(["hidden stylelint block-no-empty: undefined -> [true]"]);
    expect(report.changes[0]?.targets).toEqual(["src/site.css"]);
    expect(report.tools).toMatchObject([{ checked: 1, unread: [{ target: "broken.css", problem: expect.stringContaining("Invalid config") }] }]);
  });
});
