import { expect, it, vi } from "vitest";
import { measureInspector } from "./benchmarks/inspector.js";
import { runBenchmarks } from "./benchmarks/suite.js";
import { makeBenchmarkContext } from "./support/benchmark-context.js";

it("discards partial inspector samples if a later operation rejects", async () => {
  const context = await makeBenchmarkContext();
  const inspectorRefresh = vi.fn(async () => {
    throw new Error("Synthetic diagnostic");
  });
  await expect(
    measureInspector(
      context,
      { samples: 2 },
      {
        now: () => 0,
        inspectorOpen: async () => {},
        inspectorNavigation: async () => {},
        inspectorRefresh,
      },
    ),
  ).resolves.toEqual({ status: "failed", reason: "execution-error" });
  expect(inspectorRefresh).toHaveBeenCalledTimes(1);
});

it("keeps running after a rejected scenario and fails the command for sanitized incomplete measurements", async () => {
  const { report, exitCode } = await runBenchmarks(async (scenario) => {
    if (scenario === "startup") throw new Error("Synthetic diagnostic");
    if (scenario === "inspector") return { scenario, status: "success", metrics: { inspectorOpen: [3] } };
    return { scenario, status: "incomplete", reason: "missing-timing-event" };
  });
  expect(report.results[0]).toEqual({ scenario: "startup", status: "failed", reason: "execution-error" });
  expect(report.results.at(-1)).toEqual({
    scenario: "inspector",
    status: "incomplete",
    reason: "invalid-measurements",
  });
  expect(exitCode).toBe(1);
});
