import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    setupFiles: ["tests/support/windows-files.ts"],
    // Keeps the compiler scratch area of the tests out of the user's application data.
    env: { LOCALAPPDATA: fileURLToPath(new URL("node_modules/.local-app-data", import.meta.url)) },
  },
});
