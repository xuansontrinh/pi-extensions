import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/benchmarks/startup-profile.run.ts"],
    // The JSON is the report; Vitest's default reporter prints host paths.
    reporters: [{}],
  },
});
