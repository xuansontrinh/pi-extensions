import { unlink } from "node:fs/promises";
import { expect, expectTypeOf, it, onTestFinished, vi } from "vitest";
import { writeSyntheticHistory } from "./benchmarks/history-fixture.js";
import { measureInspector } from "./benchmarks/inspector.js";
import { runBenchmarks } from "./benchmarks/suite.js";
import { makeBenchmarkContext } from "./support/benchmark-context.js";
import { benchmarkScenarios } from "./support/benchmark-scenarios.js";
import * as history from "./support/history.js";

it("rejects a synthetic history write when the completion append fails", async () => {
  const { agentDir } = await makeBenchmarkContext();
  const { writtenSession } = history;
  const sessionStarter = vi.spyOn(history, "writtenSession").mockImplementation(async (...args) => {
    const session = await writtenSession(...args);
    await unlink(session.record);
    return session;
  });
  onTestFinished(() => void sessionStarter.mockRestore());

  await expect(writeSyntheticHistory(agentDir, 1)).rejects.toThrow("Synthetic history completion warned");
});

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

it.each([
  { scenario: "startup", status: "failed", reason: "execution-error" },
  { scenario: "inspector", status: "incomplete", reason: "invalid-measurements" },
])("reports every scenario and exits nonzero when only $scenario is $status", async (expected) => {
  const { report, exitCode } = await runBenchmarks(async (scenario) => {
    if (scenario === expected.scenario) {
      if (scenario === "startup") throw new Error("Synthetic diagnostic");
      return { scenario, status: "success", metrics: { inspectorOpen: [3] } };
    }
    const metrics = Object.fromEntries(benchmarkScenarios[scenario]!.map((name) => [name, [1]]));
    return { scenario, status: "success", metrics };
  });

  expect(report.results.map(({ scenario }) => scenario).sort()).toEqual(Object.keys(benchmarkScenarios).sort());
  expect(report.results.filter(({ status }) => status !== "success")).toEqual([expected]);
  expectTypeOf(exitCode).toEqualTypeOf<0 | 1>();
  expect(exitCode).toBe(1);
});
