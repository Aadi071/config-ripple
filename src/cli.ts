#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { currentPullRequest, publish } from "./github.js";
import { FORMATS, markdown, text, type Format } from "./report.js";
import { check } from "./run.js";
import { SetupError } from "./types.js";

const HELP = `Usage: config-ripple [folder] --base <ref> [options]

Compares the final ESLint and TypeScript settings before and after a change,
and points out what changed without a config file being edited.

Options:
  -b, --base <ref>     branch, tag or commit to compare with, from where the branches
                       split. Not needed for a pull request in GitHub Actions
      --head <ref>     check this instead of the working folder
  -f, --format <name>  text (default), json, markdown, or github (job summary and comment)
  -c, --config <file>  config file, relative to the repo root
      --verbose        show long lists in full, and every change on its own
  -h, --help           show this help
  -v, --version        show the version

Exit codes:
  0  finished, whether or not settings changed
  1  a change matches "failOn" in config-ripple.config.json
  2  the check could not finish, or one of the tools could not be checked at all

Reading settings runs the project's config files and plugins, so only use this on projects you trust.`;

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      base: { type: "string", short: "b" },
      head: { type: "string" },
      format: { type: "string", short: "f", default: "text" },
      config: { type: "string", short: "c" },
      verbose: { type: "boolean", default: false },
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
    },
  });
  if (values.help) {
    console.log(HELP);
    return 0;
  }
  if (values.version) {
    const manifest = readFileSync(new URL("../package.json", import.meta.url), "utf8");
    console.log((JSON.parse(manifest) as { version: string }).version);
    return 0;
  }
  const format = values.format as Format;
  if (!FORMATS.includes(format)) throw new SetupError(`Unknown format: ${format}`);
  if (positionals.length > 1) throw new SetupError("Give at most one folder");

  const pullRequest = format === "github" ? currentPullRequest() : undefined;
  try {
    const { report, exitCode } = await check({
      dir: positionals[0] ?? process.cwd(),
      ...(values.base !== undefined && { base: values.base }),
      ...(values.head !== undefined && { head: values.head }),
      ...(values.config !== undefined && { configFile: values.config }),
      ...(pullRequest && { pullRequest }),
      log: (message) => console.error(message),
    });
    console.log(format === "json" ? JSON.stringify(report, null, 2) : format === "markdown" ? markdown(report, Infinity) : text(report, values.verbose || format === "github"));
    if (format === "github") await publish(markdown(report), report.changes.length > 0 || exitCode === 2, pullRequest);
    return exitCode;
  } catch (error) {
    // An older comment would now be wrong, so it must say that this check failed.
    if (format === "github" && error instanceof SetupError) {
      await publish(`### config-ripple\n\nThe check could not finish, so nothing is known about the settings. The log of this job has the reason.`, false, pullRequest);
    }
    throw error;
  }
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    const expected = error instanceof SetupError || String((error as { code?: string }).code).startsWith("ERR_PARSE_ARGS");
    console.error(`config-ripple: ${expected ? (error as Error).message : ((error as Error).stack ?? String(error))}`);
    process.exitCode = 2;
  },
);
