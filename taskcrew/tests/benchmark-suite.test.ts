import { globSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import { configDefaults } from "vitest/config";
import benchmarkConfig from "../vitest.benchmark.config.js";
import defaultConfig from "../vitest.config.js";
import type { runScenario } from "./benchmarks/harness.js";
import type { ScenarioResult } from "./benchmarks/report.js";
import { runBenchmarks } from "./benchmarks/suite.js";
import { benchmarkScenarios } from "./support/benchmark-scenarios.js";

const packageRoot = new URL("../", import.meta.url);
const incomplete = { status: "incomplete", reason: "missing-timing-event" } as const;
const failed = { status: "failed", reason: "execution-error" } as const;

it.each<{ outcome: string; replacements: Record<string, ScenarioResult>; exitCode: 0 | 1 }>([
  { outcome: "all successes", replacements: {}, exitCode: 0 },
  { outcome: "an incomplete scenario", replacements: { startup: incomplete }, exitCode: 1 },
  { outcome: "a failed scenario", replacements: { "preparation-1": failed }, exitCode: 1 },
  {
    outcome: "both incomplete and failed scenarios",
    replacements: { startup: incomplete, "preparation-1": failed },
    exitCode: 1,
  },
])("reports every benchmark outcome and the correct exit code with $outcome", async ({ replacements, exitCode }) => {
  const runner = vi.fn<typeof runScenario>(async (scenario) => {
    const names = benchmarkScenarios[scenario];
    if (!names) throw new Error(`Unexpected benchmark scenario: ${scenario}`);
    const metrics = Object.fromEntries(names.map((name, index) => [name, [100_000 + index, index]]));
    return { scenario, status: "success", ...replacements[scenario], metrics };
  });

  const result = await runBenchmarks(runner);
  expect(result.exitCode).toBe(exitCode);
  expect(result.report.unit).toBe("ms");
  expect(runner.mock.calls.map(([id]) => id).sort()).toEqual(Object.keys(benchmarkScenarios).sort());
  for (const [, callback] of runner.mock.calls) expect(callback).toEqual(expect.any(Function));

  const results = Object.entries(benchmarkScenarios).map(([scenario, names]) => {
    if (replacements[scenario]) return { scenario, ...replacements[scenario] };
    return {
      scenario,
      status: "success",
      metrics: Object.fromEntries(
        names.map((name, index) => [
          name,
          { samples: [100_000 + index, index], count: 2, median: 50_000 + index, min: index, max: 100_000 + index },
        ]),
      ),
    };
  });
  expect(result.report.results).toHaveLength(results.length);
  expect(result.report.results).toEqual(expect.arrayContaining(results));
});

it("selects benchmark workloads only through the opt-in benchmark script", async () => {
  const { scripts } = JSON.parse(await readFile(new URL("package.json", packageRoot), "utf8")) as {
    scripts: Record<string, string>;
  };
  expect(scripts.benchmark).toMatch(/\bvitest\b.*(?:--config|-c)[ =]+(?:\.\/)?vitest\.benchmark\.config\.ts\b/);
  for (const script of ["test", "typecheck", "format:check"]) {
    for (const prefix of ["pre", "", "post"]) expect(scripts[`${prefix}${script}`] ?? "").not.toMatch(/\bbenchmark\b/);
  }

  const selectedFiles = ({ test }: typeof defaultConfig) =>
    globSync(test?.include ?? configDefaults.include, {
      cwd: fileURLToPath(packageRoot),
      exclude: test?.exclude ?? configDefaults.exclude,
    });
  const benchmarkFiles = selectedFiles(benchmarkConfig);
  const defaultFiles = selectedFiles(defaultConfig);
  expect(benchmarkFiles.length).toBeGreaterThan(0);
  for (const file of benchmarkFiles) expect(defaultFiles).not.toContain(file);
});

it("runs benchmarks with isolated scratch storage and no Windows filesystem simulation", () => {
  const root = fileURLToPath(packageRoot);
  const setupFiles = [benchmarkConfig.test?.setupFiles ?? []].flat().map((file) => resolve(root, file));

  expect(setupFiles).toContain(resolve(root, "tests/support/local-app-data.ts"));
  expect(setupFiles).not.toContain(resolve(root, "tests/support/windows-files.ts"));
});
