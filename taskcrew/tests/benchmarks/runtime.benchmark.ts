import { expect, it } from "vitest";
import { runBenchmarks } from "./suite.js";

// Workload deadlines let scenarios finish cleanup and reporting even on slow hosts.
it("reports all TaskCrew benchmark outcomes without calling a live model", async () => {
  const { report, exitCode } = await runBenchmarks();
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  expect(exitCode).toBe(0);
}, 0);
