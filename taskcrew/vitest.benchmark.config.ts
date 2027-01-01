import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/benchmarks/*.benchmark.ts"],
    setupFiles: ["tests/support/local-app-data.ts"],
    fileParallelism: false,
  },
});
