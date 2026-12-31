import { defineConfig } from "vitest/config";
import base from "./vitest.config.js";

export default defineConfig({
  test: {
    ...base.test,
    include: ["tests/benchmarks/*.benchmark.ts"],
    fileParallelism: false,
  },
});
