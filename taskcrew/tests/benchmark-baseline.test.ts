import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { expect, it } from "vitest";
import type { buildReport } from "./benchmarks/report.js";
import { benchmarkScenarios } from "./support/benchmark-scenarios.js";

const baselineFile = new URL("../benchmarks/baseline.json", import.meta.url);
const documentation = readFileSync(new URL("../BENCHMARKS.md", import.meta.url), "utf8");
const prose = documentation.replace(/^ *(`{3,}|~{3,})[^\r\n]*\r?\n[\s\S]*?^ *\1[ \t]*\r?$/gm, "");

it("records complete sample groups and correct statistics for each successful scenario in an allowlisted JSON baseline", () => {
  expect(existsSync(baselineFile), "benchmarks/baseline.json").toBe(true);
  const json = readFileSync(baselineFile, "utf8");
  const report = JSON.parse(json) as ReturnType<typeof buildReport>;
  const stringCount = (text: string) => text.match(/"(?:[^"\\]|\\.)*"/g)?.length ?? 0;
  expect(stringCount(json), "JSON strings lost to duplicate keys").toBe(stringCount(JSON.stringify(report)));
  const version = /^v?\d+\.\d+\.\d+$/;

  expect(report).toStrictEqual({
    unit: "ms",
    environment: {
      os: expect.stringMatching(
        /^(?:aix|android|darwin|freebsd|haiku|linux|openbsd|sunos|win32|cygwin|netbsd|AIX|Darwin|FreeBSD|Linux|OpenBSD|SunOS|Windows_NT)$/,
      ),
      arch: expect.stringMatching(/^(?:arm|arm64|ia32|loong64|mips|mipsel|ppc64|riscv64|s390x|x64)$/),
      nodeVersion: expect.stringMatching(version),
      piVersion: expect.stringMatching(version),
    },
    results: expect.any(Array),
  });
  expect(report.results.map(({ scenario }) => scenario).sort()).toEqual(Object.keys(benchmarkScenarios).sort());
  for (const result of report.results) {
    const { scenario } = result;
    expect(result.status, scenario).toBe("success");
    if (result.status !== "success") continue;
    const metricNames = benchmarkScenarios[scenario]!;
    const metrics = Object.fromEntries(
      metricNames.map((metric) => {
        const samples = result.metrics?.[metric]?.samples;
        const label = `${scenario}/${metric}`;
        assert(Array.isArray(samples), `${label} must have a sample array`);
        expect(samples.length, label).toBeGreaterThan(0);
        expect(
          samples.every((sample) => Number.isFinite(sample) && sample >= 0),
          label,
        ).toBe(true);
        const sorted = [...samples].sort((a, b) => a - b);
        const count = sorted.length;
        const mid = Math.floor(count / 2);
        const median = count % 2 ? sorted[mid] : (sorted[mid - 1]! + sorted[mid]!) / 2;
        return [metric, { samples, count, median, min: sorted[0], max: sorted.at(-1) }];
      }),
    );
    expect(result, scenario).toStrictEqual({ scenario, status: "success", metrics });

    const delegation = /^(?:foreground|background)-([123])$/.exec(scenario);
    const taskCount = Number(delegation?.[1] ?? 1);
    const repetitionMetric = delegation
      ? "submissionToCompletion"
      : scenario.startsWith("startup")
        ? "parentStartup"
        : metricNames[0]!;
    const repetitions = metrics[repetitionMetric]!.samples.length;
    const samplesPerRepetition: Readonly<Record<string, number>> = {
      spawnToRequest: 2,
      requestToCompletion: 2,
      queueWait: taskCount,
      execution: taskCount,
      taskCompletion: taskCount,
    };
    for (const [metric, { samples }] of Object.entries(metrics)) {
      expect(samples, `${scenario}/${metric} relative to ${repetitionMetric}`).toHaveLength(
        repetitions * (samplesPerRepetition[metric] ?? 1),
      );
    }
  }
});

it("links from the documentation to the separate baseline JSON without embedding the report", () => {
  expect(
    /(?<!!)\[[^\]\r\n]+\]\((?:\.\/)?benchmarks\/baseline\.json\)/.test(prose),
    "Markdown link to benchmarks/baseline.json",
  ).toBe(true);
  expect(/"results"\s*:\s*\[/.test(documentation), "embedded JSON results").toBe(false);
});

it("summarizes measured baseline timings in prose or a table", () => {
  expect(prose).toMatch(/\bmedians?\b/i);
  expect(prose).toMatch(/\b(?:ms|milliseconds)\b/i);
  expect(
    /\b\d+(?:\.\d+)?\s*(?:ms|milliseconds)\b|^[ \t]*\|.*\|[ \t]*`?\d+(?:\.\d+)?`?[ \t]*\|/im.test(prose),
    "numeric timing in prose or in a table cell",
  ).toBe(true);
});

it("explains how to reproduce and compare the baseline and what the timings cannot isolate or cover", () => {
  const text = prose.replace(/\s+/g, " ");
  expect(documentation).toMatch(/\bnpm --prefix taskcrew run benchmark\b/);
  const sentences = text.split(/[.!?]/);
  expect(
    sentences.some(
      (sentence) => /\bcompar(?:e|ing|isons?)\b/i.test(sentence) && /\b(?:medians?|ranges?|samples?)\b/i.test(sentence),
    ),
    "instructions to compare timing summaries",
  ).toBe(true);
  expect(text).toMatch(/\b(?:inseparable|cannot isolate|(?:does|do) not isolate|not additive)\b/i);
  expect(
    sentences.some(
      (sentence) =>
        /\b(?:platforms?|Linux|macOS|Windows)\b/i.test(sentence) &&
        /\b(?:unmeasured|untested|not (?:measured|tested)|only)\b/i.test(sentence),
    ),
    "limitation for unmeasured platforms",
  ).toBe(true);
  expect(text).toMatch(/\b(?:in[- ]memory|memory) terminal\b/i);
  expect(
    sentences.some(
      (sentence) =>
        /\b(?:physical|real|hardware)\b.*\b(?:repaint|refresh)/i.test(sentence) &&
        /\b(?:excludes?|not|no|cannot|outside|doesn['’]t)\b/i.test(sentence),
    ),
    "physical terminal repaint is outside the measurement",
  ).toBe(true);
});

it("ranks optimization recommendations and ties each to benchmark evidence", () => {
  const recommendations = /^#{1,6}[ \t]+[^\r\n]*\b(?:recommendations?|optimization priorities)\b.*$([\s\S]*)/im.exec(
    prose,
  )?.[1];
  expect(recommendations, "optimization recommendations").toBeDefined();
  const ranks = [
    ...recommendations!.matchAll(
      /^[ \t]*(?:#{1,6}\s+|[-*]\s+|\|\s*)?(?:\*\*)?(?:\d+[.)]|(?:priority\s*|p)\d+|\d+\s*\|)/gim,
    ),
  ];
  expect(ranks.length, "ranked recommendations").toBeGreaterThanOrEqual(2);
  const normalize = (text: string) =>
    text
      .replace(/([a-z])([A-Z])/g, "$1 $2")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ");
  const evidence = [
    ...Object.keys(benchmarkScenarios).flatMap((scenario) => [scenario, scenario.split("-")[0]!]),
    ...Object.values(benchmarkScenarios).flat(),
  ].map(normalize);
  for (const [index, rank] of ranks.entries()) {
    const item = recommendations!.slice(rank.index, ranks[index + 1]?.index);
    const words = ` ${normalize(item)} `;
    expect(
      evidence.some((name) => words.includes(` ${name} `)),
      `recommendation ${index + 1} references a measured scenario or metric`,
    ).toBe(true);
    expect(item, `recommendation ${index + 1} cites timing evidence`).toMatch(
      /\b(?:medians?|samples?|ranges?)\b|\d\s*(?:ms\b|milliseconds\b|×)/i,
    );
  }
});
