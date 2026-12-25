# Contributing

Thank you for helping. Small pull requests are the easiest to review.

## Set up

```sh
npm ci
npm test
npm run typecheck
npm run build && node dist/cli.js path/to/a/repo --base main
```

`npm test` builds first, because some tests run the real command.

## The one rule

**Never say that nothing changed unless it was checked.** Anything that could not be read is listed as "not checked". In the same way, a change is only "hidden" when no config file of the repo could have caused it. When in doubt, the label is "possibly intended".

## Where things are

| File | Job |
|---|---|
| `src/run.ts` | The steps of a check, in order |
| `src/git.ts` | Base commit, changed files, temporary checkout |
| `src/install.ts` | Installs the base version, and lists changed packages |
| `src/related.ts` | Follows imports and `extends` from config files |
| `src/plugins/` | Asks ESLint and TypeScript for their final settings |
| `src/normalize.ts`, `src/compare.ts` | Make settings comparable, and find the differences |
| `src/report.ts`, `src/github.ts` | Text, comment and job summary |

## Tests

Tests create small Git repos with a "before" and an "after". See `test/fixture.ts`. Presets are packed into the repo itself, so the tests need no network. Only `npm run test:managers` does: it downloads pnpm, Yarn and Bun, and runs the same upgrade with each of them. A bug fix needs a test that fails without it.

## Good first contributions

- A setting that is reported although nothing really changed
- A [plugin](docs/plugins.md) for another tool, such as Prettier, Stylelint or Babel
- Support for Yarn Plug'n'Play
