import { realpath, stat } from "node:fs/promises";
import { afterEach, expect, it, vi } from "vitest";
import { runScenario } from "./benchmarks/harness.js";
import { buildReport } from "./benchmarks/report.js";
import { isolateTempDir } from "./support/isolated-run.js";

const scenario = "agent-discovery" as const;
const measured = { status: "success" as const, metrics: { discovery: [12, 15, 11], configuration: [3, 4, 3] } };
const outcome = { scenario, ...measured };

afterEach(() => vi.unstubAllEnvs());

it("runs each scenario with a fresh project and Pi profile and returns measurements for the report", async () => {
  await isolateTempDir();
  const directories: string[] = [];
  const signals: AbortSignal[] = [];

  for (let run = 0; run < 2; run++) {
    const result = await runScenario(scenario, async ({ cwd, agentDir, signal }) => {
      signals.push(signal);
      for (const dir of [cwd, agentDir]) {
        if ((await stat(dir)).isDirectory()) directories.push(await realpath(dir));
      }
      return measured;
    });

    expect(result).toEqual(outcome);
    expect(buildReport([result]).results).toMatchObject([{ scenario, status: "success" }]);
  }

  expect(new Set(directories).size).toBe(4);
  expect(signals).toEqual([expect.any(AbortSignal), expect.any(AbortSignal)]);
});

it("does not report extra error, path, prompt, reply or credential data attached to an outcome", () => {
  const enriched = {
    ...outcome,
    error: new Error("Synthetic diagnostic"),
    cwd: "/synthetic/private/project",
    prompt: "Synthetic prompt",
    reply: "Synthetic reply",
    apiKey: "synthetic-credential",
  };

  expect(buildReport([enriched])).toEqual(buildReport([outcome]));
});

const unapproved = "synthetic-unapproved-identifier";
it.each([
  { field: "scenario", input: { ...outcome, scenario: unapproved } },
  { field: "metric", input: { ...outcome, metrics: { ...measured.metrics, [unapproved]: [6] } } },
  { field: "status", input: { ...outcome, status: unapproved } },
  { field: "reason", input: { scenario: "startup", status: "incomplete", reason: unapproved } },
  {
    field: "measurement",
    input: { ...outcome, metrics: { ...measured.metrics, discovery: [-73.5] } },
    forbidden: "-73.5",
  },
])("does not emit an invalid $field", async ({ input, forbidden = unapproved }) => {
  const candidate = [input] as unknown as Parameters<typeof buildReport>[0];
  const [attempt] = await Promise.allSettled([Promise.resolve().then(() => buildReport(candidate))] as const);

  if (attempt.status === "fulfilled") {
    expect(JSON.stringify(attempt.value)).not.toContain(forbidden);
  } else {
    expect(attempt.reason).toBeInstanceOf(Error);
  }
});
