// Add { "plugins": ["./stylelint-plugin.mjs"] } to config-ripple.config.json.
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

// Use each checkout's ES module. Resolving "stylelint" with require would pick its deprecated CommonJS entry in v16.
async function load(root) {
  const require = createRequire(path.join(root, "package.json"));
  const manifest = require.resolve("stylelint/package.json");
  const entry = require(manifest).exports["."];
  const url = new URL(entry.import?.default ?? entry.import ?? entry.default, pathToFileURL(manifest));
  return (await import(url.href)).default;
}

export default {
  name: "stylelint",
  configFiles: ["**/.stylelintrc", "**/.stylelintrc.*", "**/stylelint.config.*"],

  async targets(_root, files) {
    // Overrides can apply to just one file in a folder.
    return files.filter((file) => /\.(css|scss|less)$/i.test(file));
  },

  async resolve(root, target) {
    const stylelint = await load(root);
    const file = path.join(root, target);
    try {
      const config = await stylelint.resolveConfig(file, { cwd: root });
      return config ? (config.rules ?? {}) : null;
    } catch (error) {
      // Stylelint 16 throws when no config is found. Other errors must stay visible as "not checked".
      if (error?.name === "ConfigurationError" && error.message === `No configuration provided for ${file}`) return null;
      throw error;
    }
  },
};
