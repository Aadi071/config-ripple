// A small, complete plugin. Add it with { "plugins": ["./prettier-plugin.mjs"] } in config-ripple.config.json.
import { createRequire } from "node:module";
import path from "node:path";

/** Use the Prettier that is installed in that folder, not one of our own. */
const load = (root) => createRequire(path.join(root, "package.json"))("prettier");

export default {
  name: "prettier",
  configFiles: ["**/.prettierrc", "**/.prettierrc.*", "**/prettier.config.*"],

  // Prettier's settings can differ by folder and by extension, so take one file for each.
  async targets(_root, files) {
    const samples = new Map();
    for (const file of files.filter((name) => /\.([mc]?[jt]sx?|css|md|json|ya?ml)$/.test(name))) {
      const group = path.posix.dirname(file) + path.posix.extname(file);
      if (!samples.has(group)) samples.set(group, file);
    }
    return [...samples.values()];
  },

  async resolve(root, target) {
    // null means that no config covers the file.
    return load(root).resolveConfig(path.join(root, target), { editorconfig: true, useCache: false });
  },
};
