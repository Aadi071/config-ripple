# config-ripple

See how a pull request changes the final ESLint and TypeScript settings.

A shared preset can turn rules on, off or stricter without anyone editing a config file. The pull request only shows a new version number in a lockfile. `config-ripple` asks each tool for its final settings before and after the change, and reports what is different.

```
$ npx config-ripple --base main

Hidden, ESLint (2): no ESLint config file in this repo changed
  no-var: warn → error
    all 14 files: scripts/build.js, src/api/client.js, src/index.js and 11 more
  max-len: error {"code":80} → error {"code":120}
    3 files: src/api/client.js, src/index.js, src/ui/button.js

Possibly intended, TypeScript (1): tsconfig.json changed too
  noUncheckedIndexedAccess: not set → true
    1 config: tsconfig.json

Packages that changed (1). Any of them, or none, may be the cause.
  eslint-config-acme: 1.4.0 → 2.0.0

ESLint: 14 files checked on both sides
TypeScript: 1 config checked on both sides
3 settings changed: 2 hidden, 1 possibly intended.
```

It is also a way to prove that nothing changed, for example after moving a config to a new format.

## Use it

You need Node 22.12 or newer, a lockfile, and your project's dependencies installed. Reading settings runs your config files and their plugins, just as linting does, so **only run it on projects you trust**.

```sh
npx config-ripple --base main
```

The base version is checked out in a temporary folder and installed there from its lockfile, with install scripts turned off. Your own files are not touched. The folder is deleted afterwards. Outside CI that happens in the background, so it can take a moment to disappear.

| Option | Meaning |
|---|---|
| `[folder]` | Any folder in the repo. Default: the current one |
| `-b, --base` | Branch, tag or commit to compare with, from the point where the branches split |
| `--head` | Check this branch, tag or commit instead of the working folder |
| `-f, --format` | `text`, `json`, `markdown` (the comment, printed), or `github` (job summary and pull request comment) |
| `-c, --config` | Config file, relative to the repo root |
| `--verbose` | Show long lists in full, and every change on its own instead of grouped |

JSON output follows [`schema/report.schema.json`](schema/report.schema.json).

### In GitHub Actions

```yaml
name: Config changes
on: pull_request
permissions:
  contents: read
  pull-requests: write
jobs:
  config-ripple:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-node@v7
        with:
          node-version: 24
          cache: npm
      - run: npm ci
      - run: npx config-ripple --format github
        env:
          GITHUB_TOKEN: ${{ github.token }}
```

This keeps one comment up to date, and makes none when there is nothing to report. Pull requests from forks may not write comments, so for those the result is in the job summary only.

- When no lockfile, `package.json` or known config file changed, it stops at once and installs nothing.
- Use the `pull_request` trigger. `pull_request_target` is refused, because it would run code from a fork with write access to your repo.
- `GITHUB_TOKEN` is hidden from your configs and from the package manager. If your `.npmrc` needs a token for private packages, pass it under another name, such as `NODE_AUTH_TOKEN`.

## What the results mean

| Label | Meaning |
|---|---|
| **Hidden** | A setting changed, but no config file of that tool in this repo did |
| **Possibly intended** | A setting changed, and so did one of those config files |

Config files include the local files they import or extend, and packages that live in the same repo. If a config reads files in a way that cannot be followed, its changes are "possibly intended".

The report lists the packages that changed. It does not claim that one of them caused a difference.

| Exit code | Meaning |
|---|---|
| 0 | Finished, whether or not settings changed |
| 1 | A change matches `failOn` |
| 2 | The check could not finish, or a whole tool could not be checked |

A single config that cannot be read is listed under "Not checked". It is never counted as unchanged.

## Configuration

Optional file `config-ripple.config.json` in the repo root:

```json
{
  "failOn": ["hidden"],
  "ignore": ["eslint:max-len", "eslint:@stylistic/*"],
  "eslint": { "sampleFiles": ["src/index.ts", "tests/setup.ts"] },
  "plugins": ["./my-plugin.mjs"]
}
```

- **`failOn`**: labels that make the check fail: `hidden`, `possibly-intended` or both. Default: none.
- **`ignore`**: settings to leave out, as `tool:setting`. `*` stands for any text, and `typescript:*` turns a whole tool off.
- **`eslint.sampleFiles`**: the files to ask ESLint about, instead of the automatic sample.
- **`plugins`**: more tools. See [Writing a plugin](docs/plugins.md).

## What it supports

- **ESLint 9 and newer**, with `eslint.config.*`. Settings can differ by file, so it checks one file from each group of files with the same folder and extension, up to 40 groups. The report says when groups were left out.
- **TypeScript**: every `tsconfig*.json`, with everything it extends.
- **Package managers:** npm, pnpm, Yarn and Bun.

## Limits

- `tsc --showConfig` does not print the defaults built into TypeScript. When the TypeScript version changes, the report says that these may also have changed.
- A rule can behave differently in a new version while its settings stay the same. This is not detected.
- The old `.eslintrc` format is not supported.
- Yarn Plug'n'Play, the default in newer Yarn versions, is not supported. Yarn needs `nodeLinker: node-modules` or `nodeLinker: pnpm`.
- A rule that is off and a rule that is not set count as the same.

## Contributing

Ideas, bug reports and plugins are welcome. Start with [CONTRIBUTING.md](CONTRIBUTING.md).

## Licence

[MIT](LICENSE)
