import { VERSION } from "@earendil-works/pi-coding-agent";
import { copySamples, summarize } from "./measure.js";

const startupMetrics = [
  "parentStartup",
  "firstDelegation",
  "subsequentDelegation",
  "spawnToRequest",
  "requestToCompletion",
] as const;
const preparationMetrics = [
  "discovery",
  "configuration",
  "trustLookup",
  "permissionVerification",
  "repeatedDiscovery",
] as const;
const foregroundMetrics = ["submissionToCompletion", "queueWait", "execution", "taskCompletion"] as const;
const backgroundMetrics = [...foregroundMetrics, "acknowledgement"] as const;
const historyMetrics = ["historyRead", "historyWrite", "historyCleanup"] as const;

const metricsByScenario = {
  "agent-discovery": ["discovery", "configuration"],
  startup: startupMetrics,
  "startup-instructions": startupMetrics,
  "startup-local-extension": startupMetrics,
  "preparation-1": preparationMetrics,
  "preparation-10": preparationMetrics,
  "preparation-50": preparationMetrics,
  "foreground-1": foregroundMetrics,
  "foreground-2": foregroundMetrics,
  "foreground-3": foregroundMetrics,
  "background-1": backgroundMetrics,
  "background-2": backgroundMetrics,
  "background-3": backgroundMetrics,
  activity: ["activityProcessing", "activityRendering"],
  "history-small": historyMetrics,
  "history-large": historyMetrics,
  inspector: ["inspectorOpen", "inspectorNavigation", "inspectorRefresh"],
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
  if (!input || Object.keys(input).length !== required.length) return undefined;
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

function releaseVersion(version: string): string {
  return /^v?\d+\.\d+\.\d+$/.test(version) ? version : "unknown";
}

export function buildReport(results: ScenarioOutcome[]) {
  return {
    unit: "ms" as const,
    environment: {
      os: process.platform,
      arch: process.arch,
      nodeVersion: releaseVersion(process.version),
      piVersion: releaseVersion(VERSION),
    },
    results: Array.from({ length: results.length }, (_, index) => {
      const result = results[index];
      if (!result || !Object.hasOwn(results, index)) throw new Error("Missing benchmark outcome");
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
