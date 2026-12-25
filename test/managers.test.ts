/** The same upgrade with every package manager. They are downloaded from npm, so this needs a network. */
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import { run } from "../src/process.js";
import type { Report } from "../src/types.js";
import { brief, cli, commit, git, manifest, pack, readText, temporaryFolder, usePreset, write, type Files, type Package } from "./fixture.js";

const shell = process.platform === "win32";

/** Writes down that an install script ran, and whose it was. */
const mark = (owner: string): string => `require("node:fs").appendFileSync(process.env.MARK, "${owner} ");\n`;

/** The settings come from a package of the preset, so every link between packages has to work. */
const published: Record<string, Package[]> = {
  "eslint-config-acme": ["1.0.0", "2.0.0"].map((version) => ({
    version,
    files: { "index.js": 'import rules from "acme-rules";\nexport default [{ rules }];\n', "package.json": { dependencies: { "acme-rules": version } } },
  })),
  "acme-rules": [
    { version: "1.0.0", rules: { "no-var": "warn" } },
    { version: "2.0.0", rules: { "no-var": "error" } },
  ].map(({ version, rules }) => ({
    version,
    files: { "index.js": `export default ${JSON.stringify(rules)};\n`, "mark.cjs": mark("package") },
    scripts: { postinstall: "node mark.cjs" },
  })),
  "@acme/tsconfig": [
    { version: "1.0.0", strict: false },
    { version: "2.0.0", strict: true },
  ].map(({ version, strict }) => ({ version, files: { "tsconfig.json": { compilerOptions: { strict } } } })),
};

let server: Server;
let registry: string;

/** The part of the npm registry that is used, so that the lockfiles are like real ones. */
beforeAll(async () => {
  server = createServer((request, response) => {
    const [name = "", file] = decodeURIComponent(request.url!.slice(1)).split("/-/");
    const versions = published[name];
    if (!versions) return void response.writeHead(404).end("{}");
    const wanted = versions.find(({ version }) => file === `${version}.tgz`);
    if (wanted) return void response.end(pack(name, wanted));
    const details = versions.map((content) => {
      const integrity = `sha512-${createHash("sha512").update(pack(name, content)).digest("base64")}`;
      const dist = { tarball: `${registry}${name}/-/${content.version}.tgz`, integrity };
      return [content.version, { ...manifest(name, content), ...(content.scripts && { hasInstallScript: true }), dist }];
    });
    // Some package managers do not install versions that are only hours old.
    const time = Object.fromEntries(["created", "modified", ...versions.map(({ version }) => version)].map((key) => [key, "2020-01-01T00:00:00.000Z"]));
    const body = { name, "dist-tags": { latest: versions.at(-1)!.version }, versions: Object.fromEntries(details), time };
    response.setHeader("content-type", "application/json").end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  registry = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
});
afterAll(() => server.close());

const downloads = new Map<string, Promise<string>>();

/** Download a package manager. The result is the folder with its command. */
function download(name: string): Promise<string> {
  const start = async (): Promise<string> => {
    const dir = temporaryFolder();
    write(dir, { "package.json": { private: true } });
    await run("npm", ["install", name, "--no-audit", "--no-fund", "--prefer-offline"], { cwd: dir, shell });
    return path.join(dir, "node_modules/.bin");
  };
  if (!downloads.has(name)) downloads.set(name, start());
  return downloads.get(name)!;
}

interface Manager {
  from: string;
  install: [command: string, ...args: string[]];
  /** Extra files. Install scripts are allowed there, so that a test can see when they run on the base version. */
  files?: Files;
  manifest?: object;
}

const yarn4 = (nodeLinker: string): Manager => ({
  from: "@yarnpkg/cli-dist@4.19.0",
  install: ["yarn", "install", "--no-immutable"],
  files: { "yarn.lock": "", ".yarnrc.yml": `nodeLinker: ${nodeLinker}\nenableScripts: true\nunsafeHttpWhitelist: ["127.0.0.1"]\n` },
});
const bun: Manager = { from: "bun@1.5.0", install: ["bun", "install"], manifest: { trustedDependencies: ["acme-rules"] } };

const managers: Record<string, Manager> = {
  pnpm: {
    from: "pnpm@12.30.1",
    install: ["pnpm", "install", "--no-frozen-lockfile"],
    files: { "pnpm-workspace.yaml": "packages: []\ndangerouslyAllowAllBuilds: true\n" },
  },
  "Yarn 1": { from: "yarn@1.22.22", install: ["yarn", "install", "--non-interactive"] },
  "Yarn 4": yarn4("node-modules"),
  "Yarn 4 with links, as pnpm": yarn4("pnpm"),
  Bun: bun,
  "Bun with workspaces": {
    ...bun,
    manifest: { ...bun.manifest, workspaces: ["packages/*"] },
    files: { "packages/a/package.json": { name: "a", version: "1.0.0" } },
  },
};

/** A repo where this package manager installed version 1 on `main`, and then version 2 on `change`. */
async function upgrade({ from, install: [command, ...args], files, manifest: more }: Manager): Promise<{ dir: string; env: NodeJS.ProcessEnv; ran: () => string }> {
  const [bin, own, dir] = [await download(from), temporaryFolder(), temporaryFolder()];
  const env = {
    PATH: bin + path.delimiter + process.env.PATH,
    MARK: path.join(own, "mark"),
    // Keep the test packages out of the caches of this computer. Yarn 1 also leaves temporary folders.
    ...Object.fromEntries(["TMPDIR", "TEMP", "TMP"].map((key) => [key, own])),
    BUN_INSTALL_CACHE_DIR: path.join(own, "cache"),
    YARN_CACHE_FOLDER: path.join(own, "cache"),
    YARN_GLOBAL_FOLDER: path.join(own, "global"),
    YARN_NPM_REGISTRY_SERVER: registry,
    YARN_ENABLE_TELEMETRY: "0",
    pnpm_config_store_dir: path.join(own, "store"),
    pnpm_config_cache_dir: path.join(own, "cache"),
  };
  const use = async (version: string): Promise<void> => {
    const devDependencies = { "@acme/tsconfig": version, "eslint-config-acme": version };
    write(dir, { "package.json": { name: "fixture", version: "1.0.0", private: true, type: "module", scripts: { postinstall: "node mark.cjs" }, devDependencies, ...more } });
    await run(command, args, { cwd: dir, shell, env });
    commit(dir, version);
  };
  git(dir, "init", "--quiet", "-b", "main");
  write(dir, {
    ".gitignore": "node_modules\n.yarn\n.pnp.*\n",
    ".npmrc": `registry=${registry}\n`,
    "mark.cjs": mark("root"),
    "eslint.config.js": usePreset,
    "tsconfig.json": { extends: "@acme/tsconfig/tsconfig.json", include: ["src"] },
    "src/a.ts": "export const a = 1;\n",
    "src/b.js": "export const b = 1;\n",
    ...files,
  });
  await use("1.0.0");
  git(dir, "checkout", "--quiet", "-b", "change");
  await use("2.0.0");
  const ran = (): string => {
    const text = readText(env.MARK);
    write(own, { mark: "" });
    return text;
  };
  return { dir, env, ran };
}

for (const [name, manager] of Object.entries(managers)) {
  test(name, { timeout: 600_000 }, async () => {
    const { dir, env, ran } = await upgrade(manager);
    // A normal install does run both scripts.
    expect(ran()).toMatch(/package.*root/);
    const { code, stdout, stderr } = await cli(["--base", "main", "--format", "json"], dir, env);
    expect(code, stderr).toBe(0);
    expect(ran()).toBe("");
    expect(git(dir, "status", "--porcelain")).toBe("");
    const report = JSON.parse(stdout) as Report;
    expect(report.changes.map((change) => [brief(change), ...change.targets]).sort()).toEqual([
      ['hidden eslint no-var: ["warn"] -> ["error"]', "eslint.config.js", "mark.cjs", "src/b.js"],
      ["hidden typescript strict: false -> true", "tsconfig.json"],
    ]);
    expect(report.tools.map(({ name, unread }) => [name, unread])).toEqual([["eslint", []], ["typescript", []]]);
    const version = { before: ["1.0.0"], after: ["2.0.0"] };
    expect(report.packages).toEqual([
      { name: "@acme/tsconfig", ...version, direct: true },
      { name: "eslint-config-acme", ...version, direct: true },
      { name: "acme-rules", ...version, direct: false },
    ]);
  });
}

test("Yarn Plug'n'Play gives exit code 2 and says what to do", { timeout: 600_000 }, async () => {
  const { dir, env } = await upgrade(yarn4("pnp"));
  const { code, stdout, stderr } = await cli(["--base", "main"], dir, env);
  expect(code).toBe(2);
  expect(stdout).toBe("");
  expect(stderr).toContain(`Yarn Plug'n'Play is not supported. Both versions need "nodeLinker: node-modules" in .yarnrc.yml`);
});
