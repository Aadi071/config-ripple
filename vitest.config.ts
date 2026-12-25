import path from "node:path";
import { defineConfig } from "vitest/config";

// Temporary folders go inside this project, so that both sides of a fixture find its installed ESLint and TypeScript.
const temporary = path.resolve(import.meta.dirname, "tmp-fixtures");

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    testTimeout: 120_000,
    sequence: { concurrent: true },
    maxConcurrency: 4,
    env: { TMPDIR: temporary, TEMP: temporary, TMP: temporary },
  },
});
