import { VERSION } from "@earendil-works/pi-coding-agent";
import { copySamples, summarize } from "./measure.js";

const metricsByScenario = {
  "agent-discovery": ["discovery", "configuration"],
  startup: [],
} as const;

export type Scenario = keyof typeof metricsByScenario;
type Metric = (typeof metricsByScenario)[Scenario][number];
type Metrics = Partial<Record<Metric, number[]>>;

const incompleteReasons = ["missing-timing-event", "invalid-measurements"] as const;
const failureReasons = ["execution-error", "cleanup-error", "invalid-outcome"] as const;

export type ScenarioResult =
  | { status: "success"; metrics: Metrics }
  | { status: "incomplete"; reason: (typeof incompleteReasons)[number] }
  | { status: "failed"; reason: (typeof failureReasons)[number] };
export type ScenarioOutcome = { scenario: Scenario } & ScenarioResult;

export function assertScenario(scenario: Scenario): void {
  if (typeof scenario !== "string" || !Object.hasOwn(metricsByScenario, scenario)) {
    throw new Error("Unapproved benchmark scenario");
  }
}

function readMetrics(scenario: Scenario, input: Metrics): Metrics | undefined {
  const required = metricsByScenario[scenario];
  if (!required.length || !input || Object.keys(input).length !== required.length) return undefined;
  const metrics: Metrics = {};
  for (const name of required) {
    const samples = copySamples(Object.hasOwn(input, name) ? input[name] : undefined);
    if (!samples) return undefined;
    metrics[name] = samples;
  }
  return metrics;
}

export function sanitizeOutcome(scenario: Scenario, result: ScenarioResult): ScenarioOutcome {
  if (result?.status === "success") {
    const metrics = readMetrics(scenario, result.metrics);
    return metrics
      ? { scenario, status: "success", metrics }
      : { scenario, status: "incomplete", reason: "invalid-measurements" };
  }
  if (result?.status === "incomplete") {
    const reason = incompleteReasons.find((reason) => reason === result.reason);
    if (reason) return { scenario, status: "incomplete", reason };
  }
  if (result?.status === "failed") {
    const reason = failureReasons.find((reason) => reason === result.reason);
    if (reason) return { scenario, status: "failed", reason };
  }
  return { scenario, status: "failed", reason: "invalid-outcome" };
}

export function buildReport(results: ScenarioOutcome[]) {
  return {
    unit: "ms" as const,
    environment: { os: process.platform, arch: process.arch, nodeVersion: process.version, piVersion: VERSION },
    results: results.map((result) => {
      const { scenario } = result;
      assertScenario(scenario);
      const outcome = sanitizeOutcome(scenario, result);
      if (outcome.status !== "success") return outcome;
      const metrics = Object.fromEntries(
        Object.entries(outcome.metrics).map(([name, samples]) => [name, summarize(samples)]),
      );
      return { scenario, status: "success" as const, metrics };
    }),
  };
}
