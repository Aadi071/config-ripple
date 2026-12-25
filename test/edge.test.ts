import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { pullRequestBase } from "../src/git.js";
import { markdown, text } from "../src/report.js";
import { cli, commit, compareVersions, git, preset, readText, repo, run, temporaryFolder, use, usePreset, write, type Files, type Package } from "./fixture.js";

const code: Files = { "src/a.js": "export const a = 1;\n" };
const withPreset: Files = { ...code, "eslint.config.js": usePreset };
const upgrade = [
  { files: withPreset, packages: { "eslint-config-acme": preset("1.0.0", { "no-var": "warn" }) } },
  { packages: { "eslint-config-acme": preset("1.0.1", { "no-var": "error" }) } },
] as const;

const state = (dir: string): string[] => [git(dir, "status", "--porcelain", "--ignored"), git(dir, "worktree", "list"), git(dir, "branch", "--list")];

describe("safety", () => {
  test("the repo is the same before and after, and Git hooks do not run", async () => {
    const dir = repo(...upgrade);
    write(dir, { ".git/hooks/post-checkout": "#!/bin/sh\ntouch hook-ran\ntouch \"$GIT_DIR/hook-ran\"\n", "src/a.js": "export const a = 2;\n" });
    const before = state(dir);
    expect((await run(dir)).changes).toHaveLength(1);
    expect(state(dir)).toEqual(before);
    expect(existsSync(path.join(dir, ".git/hook-ran"))).toBe(false);
  });

  test("a base version that does not install gives exit code 2, never 'no changes'", async () => {
    const dir = repo(...upgrade);
    git(dir, "checkout", "--quiet", "main");
    const lockfile = readText(path.join(dir, "package-lock.json"));
    // A new checksum, because npm would take a known one from its cache.
    write(dir, { "package-lock.json": lockfile.replace(/sha512-[^"]+/, `sha512-${randomBytes(64).toString("base64")}`) });
    commit(dir, "break the package");
    git(dir, "checkout", "--quiet", "-B", "change");
    use(dir, upgrade[1].packages);
    // The new version is read during the install. The check must not end while that still runs.
    const slow = 'import { writeFileSync } from "node:fs";\nawait new Promise((resolve) => setTimeout(resolve, 5000));\nwriteFileSync("node_modules/read", "");\nexport default [];';
    write(dir, { "eslint.config.js": slow });
    const before = state(dir);
    const { code: exit, stdout, stderr } = await cli(["--base", "main"], dir);
    expect(exit).toBe(2);
    expect(stderr).toContain("The base version could not be installed with npm");
    expect(stdout).toBe("");
    expect(state(dir)).toEqual(before);
    expect(existsSync(path.join(dir, "node_modules/read"))).toBe(true);
  });

  test("install scripts do not run for the base version", async () => {
    const marker = path.join(temporaryFolder(), "ran");
    const scripts = { postinstall: `node -e "require('fs').writeFileSync(${JSON.stringify(marker).replaceAll('"', "'")}, '')"` };
    const { changes } = await compareVersions(
      { files: withPreset, packages: { "eslint-config-acme": { ...preset("1.0.0", { "no-var": "warn" }), scripts } } },
      upgrade[1],
    );
    expect(changes).toHaveLength(1);
    expect(existsSync(marker)).toBe(false);
  });

  test("repo code does not get the GitHub token", async () => {
    const dir = repo({ files: { ...code, "eslint.config.js": "export default [{ settings: { token: process.env.GITHUB_TOKEN ?? 'none' } }];" } }, { files: { "package.json": { name: "x", private: true, type: "module" } } });
    write(dir, { "eslint.config.js": "export default [{ settings: { token: 'was ' + (process.env.GITHUB_TOKEN ?? 'none') } }];" });
    const { stdout } = await cli(["--base", "main"], dir, { GITHUB_TOKEN: "secret-token" });
    expect(stdout).toContain("settings.token: none → was none");
  });
});

describe("files and configs that cannot be compared", () => {
  test("an ignored sample file is replaced by another one of its group", async () => {
    const files: Files = { "src/a.js": "", "src/b.js": "", "eslint.config.js": `${usePreset.replace("[...acme]", '[{ ignores: ["src/a.js", "*.js"] }, ...acme]')}` };
    const { report } = await compareVersions({ ...upgrade[0], files }, upgrade[1]);
    expect(report.changes[0]!.targets).toEqual(["src/b.js"]);
  });

  test("chosen sample files are used, and missing ones are named", async () => {
    const choose = (...sampleFiles: string[]): Files => ({ "config-ripple.config.json": { eslint: { sampleFiles } } });
    const { report } = await compareVersions(upgrade[0], { ...upgrade[1], files: choose("src/a.js", "src/typo.js") });
    expect(report.changes[0]!.targets).toEqual(["src/a.js"]);
    expect(report.tools[0]!.notices).toEqual([expect.stringContaining("do not exist in both versions: src/typo.js")]);
    const { report: none } = await compareVersions(upgrade[0], { ...upgrade[1], files: choose("src/typo.js") });
    expect(text(none)).toContain("No settings could be compared.");
    expect(text(none)).not.toContain("No changes");
  });

  test("a file on one side only is left out", async () => {
    const { report } = await compareVersions(upgrade[0], { ...upgrade[1], files: { "new/b.js": "", "src/a.js": "" } });
    expect(report.changes[0]!.targets).toEqual(["eslint.config.js", "src/a.js"]);
  });

  test("files that are no longer linted are reported", async () => {
    const ignoring: Package = { version: "2.0.0", files: { "index.js": 'export default [{ ignores: ["src/**"] }, { rules: { "no-var": "warn" } }];' } };
    const { changes, report } = await compareVersions(upgrade[0], { packages: { "eslint-config-acme": ignoring } });
    expect(changes).toEqual(["hidden eslint applies: true -> false"]);
    expect(text(report)).toContain("(ESLint covers the file): checked → not checked");
  });

  test("one config that cannot be read is listed, and does not fail the check", async () => {
    const files: Files = { "src/a.ts": "", "tsconfig.json": { include: ["src"] }, "app/tsconfig.json": { extends: "./.generated/tsconfig.json" } };
    const { report, exitCode } = await compareVersions({ files }, { files: { "tsconfig.json": { include: ["src"], compilerOptions: { strict: false } } } });
    expect(exitCode).toBe(0);
    expect(report.changes).toHaveLength(1);
    expect(report.tools[0]).toMatchObject({ checked: 1, unread: [{ target: "app/tsconfig.json" }] });
    expect(text(report)).toContain("1 item could not be checked");
    expect(markdown(report)).toContain("Not checked: 1 TypeScript config");
  });

  test("a whole tool that cannot be read gives exit code 2", async () => {
    const { report, exitCode } = await compareVersions(upgrade[0], { files: { "eslint.config.js": 'throw new Error("no config today");' } });
    expect(exitCode).toBe(2);
    expect(report.tools[0]!.unread[0]!.problem).toContain("no config today");
    expect(text(report)).toContain("could not be checked");
  });

  test("the old .eslintrc format is named as the reason", async () => {
    const { report, exitCode } = await compareVersions(
      { files: { ...code, ".eslintrc.json": { rules: {} } } },
      { files: { ".eslintrc.json": null, "eslint.config.js": "export default [{ rules: {} }];" } },
    );
    expect(exitCode).toBe(2);
    expect(report.tools[0]!.unread[0]!.problem).toContain(".eslintrc.json is the old ESLint config format");
  });

  test("no lockfile, or no installed packages, gives a clear message", async () => {
    const dir = repo(...upgrade);
    rmSync(path.join(dir, "node_modules"), { recursive: true });
    await expect(run(dir)).rejects.toThrow("Install them first");
    write(dir, { ".pnp.cjs": "" });
    await expect(run(dir)).rejects.toThrow("Yarn Plug'n'Play is not supported");
    const other = repo({ files: withPreset });
    write(other, { ".gitignore": "node_modules\npackage-lock.json\n" });
    git(other, "rm", "--quiet", "--cached", "package-lock.json");
    commit(other, "no lockfile");
    git(other, "branch", "--force", "main");
    write(other, { "eslint.config.js": "export default [];" });
    await expect(run(other)).rejects.toThrow("no lockfile");
  });
});

describe("default options that rules declare", () => {
  const plugin = (version: string, meta: object, options: unknown[] = []): Package => ({
    version,
    files: {
      "index.js": `const rule = { meta: ${JSON.stringify({ schema: [{ type: "object" }], ...meta })}, create: () => ({}) };
export default [{ plugins: { acme: { rules: { "a/b": rule } } }, rules: { "acme/a/b": ${JSON.stringify(["error", ...options])} } }];`,
    },
  });
  const between = (before: Package, after: Package) =>
    compareVersions({ files: withPreset, packages: { "eslint-config-acme": before } }, { packages: { "eslint-config-acme": after } });

  test("printing them is a notice, not a change", async () => {
    const { changes, report } = await between(plugin("1.0.0", {}, [{ x: 1 }]), plugin("1.1.0", { defaultOptions: [{ x: 2, y: false }] }, [{ x: 1 }]));
    expect(changes).toEqual([]);
    expect(report.tools[0]!.notices).toEqual([expect.stringContaining("1 rule prints its default options in only one")]);
  });

  test("a default that really differs is a change", async () => {
    const { changes } = await between(plugin("1.0.0", { defaultOptions: [{ x: 1 }] }), plugin("1.1.0", { defaultOptions: [{ x: 2 }] }));
    expect(changes).toEqual(['hidden eslint acme/a/b: ["error",{"x":1}] -> ["error",{"x":2}]']);
  });
});

describe("Git", () => {
  test("the base of a pull request is found in a shallow clone of the merge commit", async () => {
    const origin = repo(...upgrade);
    const head = git(origin, "rev-parse", "change");
    git(origin, "checkout", "--quiet", "main");
    write(origin, { "other.md": "newer" });
    const base = commit(origin, "newer on main");
    git(origin, "merge", "--quiet", "--no-ff", "-m", "merge", "change");
    git(origin, "config", "uploadpack.allowAnySHA1InWant", "true");
    const clone = path.join(temporaryFolder(), "clone");
    git(origin, "clone", "--quiet", "--depth=1", `file://${origin.replaceAll("\\", "/").replace(/^(?=\w:)/, "/")}`, clone);
    // The event can name an older base commit than the one that was merged with.
    expect(await pullRequestBase(clone, { number: 1, baseSha: "0".repeat(40), headSha: head })).toBe(base);
    use(clone, upgrade[1].packages);
    const { changes } = await run(clone, { pullRequest: { number: 1, baseSha: base, headSha: head } });
    expect(changes).toEqual(['hidden eslint no-var: ["warn"] -> ["error"]']);
  });

  test("unknown references and folders give a clear message", async () => {
    const dir = repo({ files: code });
    await expect(run(dir, { base: "nope" })).rejects.toThrow('Git does not know "nope"');
    await expect(run(dir, {})).rejects.toThrow("--base main");
    await expect(run(path.join(dir, "missing"))).rejects.toThrow("Not a Git repository");
  });

  // Windows has no way to send Ctrl+C to one process, so there it is stopped without a chance to clean up.
  test.skipIf(process.platform === "win32")("nothing is left when the check is stopped halfway", async () => {
    const dir = repo(...upgrade);
    write(dir, { "eslint.config.js": "await new Promise((resolve) => setTimeout(resolve, 60_000));\nexport default [];" });
    const own = temporaryFolder();
    const before = state(dir);
    const { code: exit } = await cli(["--base", "main"], dir, { TMPDIR: own }, "Comparing the final settings");
    expect(exit).toBe(130);
    expect(readdirSync(own).filter((name) => name !== "node-compile-cache")).toEqual([]);
    expect(state(dir)).toEqual(before);
  });

  test("nothing is left in the temporary folder", async ({ expect }) => {
    const dir = repo(...upgrade);
    const own = temporaryFolder();
    // Node itself may keep a compile cache there.
    const left = (): string[] => readdirSync(own).filter((name) => name !== "node-compile-cache");
    const before = state(dir);
    const { code: inCi } = await cli(["--base", "main"], dir, { TMPDIR: own, TEMP: own, TMP: own });
    expect(inCi).toBe(0);
    expect(left()).toEqual([]);
    // Elsewhere the folder is deleted in the background, but Git has forgotten the checkout at once.
    const { code: elsewhere } = await cli(["--base", "main"], dir, { TMPDIR: own, TEMP: own, TMP: own, CI: "" });
    expect(elsewhere).toBe(0);
    expect(state(dir)).toEqual(before);
    await expect.poll(left, { timeout: 30_000 }).toEqual([]);
  });
});
