import { type } from "node:os";
import { setImmediate } from "node:timers/promises";
import { VERSION } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { measure, summarize } from "./benchmarks/measure.js";
import { buildReport } from "./benchmarks/report.js";
import { withPendingWork } from "./support/temp-dir.js";

describe("benchmark measurements", () => {
  it("measures a synchronous operation with the supplied millisecond clock", async () => {
    let time = 100;
    const now = vi.fn(() => time);
    const operation = vi.fn(() => {
      time += 12.5;
    });

    await expect(measure(operation, now)).resolves.toBe(12.5);
    expect(operation.mock.calls).toEqual([[]]);
    for (const args of now.mock.calls) expect(args).toEqual([]);
  });

  it("measures through asynchronous completion", async () => {
    let time = 100;
    const elapsed = await withPendingWork((track) =>
      measure(
        () =>
          track(
            setImmediate().then(() => {
              time += 8;
            }),
            () => {},
          ),
        () => time,
      ),
    );

    expect(elapsed).toBe(8);
  });

  it("measures without a supplied clock", async () => {
    const elapsed = await measure(() => {});

    expect(Number.isFinite(elapsed)).toBe(true);
    expect(elapsed).toBeGreaterThanOrEqual(0);
  });

  it.each([
    { samples: [12, 15, 11], median: 12, min: 11, max: 15 },
    { samples: [9, 0, 5, 2], median: 3.5, min: 0, max: 9 },
    { samples: [0.25], median: 0.25, min: 0.25, max: 0.25 },
  ])("summarizes $samples in sample order", ({ samples, median, min, max }) => {
    expect(summarize([...samples])).toEqual({ samples, count: samples.length, median, min, max });
  });

  it("reports elapsed milliseconds, environment and a summary for each successful metric", () => {
    const report = buildReport([
      {
        scenario: "agent-discovery",
        status: "success",
        metrics: { discovery: [12, 15, 11], configuration: [100_000, 0] },
      },
    ]);

    expect(report).toEqual({
      unit: "ms",
      environment: {
        os: expect.any(String),
        arch: process.arch,
        nodeVersion: expect.any(String),
        piVersion: VERSION,
      },
      results: [
        {
          scenario: "agent-discovery",
          status: "success",
          metrics: {
            discovery: { samples: [12, 15, 11], count: 3, median: 12, min: 11, max: 15 },
            configuration: { samples: [100_000, 0], count: 2, median: 50_000, min: 0, max: 100_000 },
          },
        },
      ],
    });
    expect([process.platform, type()]).toContain(report.environment.os);
    expect([process.version, process.versions.node]).toContain(report.environment.nodeVersion);
  });
});
