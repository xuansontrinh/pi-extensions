import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/support/windows-diagnostics.run.ts"],
    setupFiles: ["tests/support/local-app-data.ts"],
    testTimeout: 9 * 60_000,
  },
});
