import { expect, it } from "vitest";
import { runScenario } from "./benchmarks/harness.js";
import { buildReport, type ScenarioOutcome } from "./benchmarks/report.js";

it("does not report a sparse array of timings as a success", () => {
  const discovery = new Array<number>(2);
  discovery[1] = 12;
  const report = buildReport([
    { scenario: "agent-discovery", status: "success", metrics: { discovery, configuration: [3] } },
  ]);

  expect(report.results).toEqual([
    { scenario: "agent-discovery", status: "incomplete", reason: "invalid-measurements" },
  ]);
});

it("reports only numeric elements from timing arrays with custom serialization", () => {
  const outcome = {
    scenario: "agent-discovery" as const,
    status: "success" as const,
    metrics: { discovery: [12], configuration: [3] },
  };
  const expected = JSON.stringify(buildReport([outcome]));
  Object.assign(outcome.metrics.discovery, { toJSON: () => "synthetic private data" });

  expect(JSON.stringify(buildReport([outcome]))).toBe(expected);
});

it("rejects a sparse array of outcomes rather than reporting gaps", () => {
  const outcomes = new Array<ScenarioOutcome>(2);
  outcomes[1] = { scenario: "startup", status: "incomplete", reason: "missing-timing-event" };

  expect(() => buildReport(outcomes)).toThrow("Missing benchmark outcome");
});

it("reports a plain array even when the outcome collection has custom serialization", () => {
  class Outcomes extends Array<ScenarioOutcome> {
    toJSON() {
      return "synthetic private data";
    }
  }
  const outcome = { scenario: "startup", status: "incomplete", reason: "missing-timing-event" } as const;
  const report = buildReport(new Outcomes(outcome));

  expect(Object.getPrototypeOf(report.results)).toBe(Array.prototype);
  expect(JSON.stringify(report)).toBe(JSON.stringify(buildReport([outcome])));
});

it("aborts the scenario signal before cleaning up its resources", async () => {
  const observed: boolean[] = [];
  const result = await runScenario("startup", ({ signal, onCleanup }) => {
    observed.push(signal.aborted);
    onCleanup(() => {
      observed.push(signal.aborted);
    });
    return { status: "incomplete", reason: "missing-timing-event" };
  });

  expect(result.status).toBe("incomplete");
  expect(observed).toEqual([false, true]);
});
