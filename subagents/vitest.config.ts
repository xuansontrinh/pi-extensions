import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    setupFiles: ["tests/support/windows-files.ts", "tests/support/local-app-data.ts"],
  },
});
