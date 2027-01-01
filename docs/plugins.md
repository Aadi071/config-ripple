# Writing a plugin

A plugin teaches config-ripple one more tool. It is a module whose default export is a plugin, or a list of them. Add it to `plugins` in `config-ripple.config.json`, as a relative path or a package name.

```ts
interface ConfigPlugin {
  name: string;
  configFiles: string[];
  targets(root: string, files: string[]): Promise<string[]>;
  resolve(root: string, target: string, roots: { base: string; head: string }): Promise<Record<string, unknown> | null>;
}
```

**`name`** is used in the report, and in `ignore` entries such as `prettier:tabWidth`.

**`configFiles`** are glob patterns for the files in the repo that control the tool. A pull request that changes one of them is checked, and its changes are "possibly intended". Files that they import or extend are found for you.

**`targets`** returns what to ask about, such as sample files or config files, relative to `root`. It is called for both versions, and the two lists are joined. The call for the new version comes while the base version is still being installed. `files` has every tracked file that exists in both, with forward slashes.

**`resolve`** returns the final settings for one target in one version. `root` is the folder of that version.

- Use the tool that is installed in `root`, not one of your own.
- Each key becomes one line in the report, so flatten nested settings where that helps.
- Return `null` when the tool does not cover the target.
- Throw when the settings cannot be read. The target is then listed as "not checked".
- Do not sort keys or remove the folder from paths. That is done for you.

Two complete examples:

- [Prettier](../examples/prettier-plugin.mjs) samples one file per folder and extension.
- [Stylelint](../examples/stylelint-plugin.mjs) compares the final rules for each CSS, SCSS and Less file, including file-specific overrides. Use it with Stylelint 16 or later and a `.stylelintrc`, `.stylelintrc.*` or `stylelint.config.*` file. Copy the example into your repo and add `{ "plugins": ["./stylelint-plugin.mjs"] }` to `config-ripple.config.json`.

## Optional parts

```ts
align?(setting: string, before: unknown, after: unknown): [unknown, unknown];
notices?(roots: { base: string; head: string }): Promise<string[]>;
```

**`align`** gets two values that differ. Use it when two versions of the tool print the same setting in different ways, and return both in the same form. If they are then equal, there is no change.

**`notices`** is called last. Return anything the reader must know, such as a limit of the sample.
