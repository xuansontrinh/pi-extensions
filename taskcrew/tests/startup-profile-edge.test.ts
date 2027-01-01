import { expect, it, vi } from "vitest";
import { profileStartup } from "./benchmarks/startup-profile.js";
import { mainTimings, scriptedSample, variants } from "./support/startup-profile-samples.js";

it.each([0, -1, 1.5, Infinity, NaN])("rejects sample count %s before starting a child", async (samples) => {
  const runSample = vi.fn();
  await expect(profileStartup({ samples, runSample })).rejects.toThrow(RangeError);
  expect(runSample).not.toHaveBeenCalled();
});

it.each([
  {
    fault: "partial",
    timingGroup: `--- Startup Timings: main ---
  createAgentSessionRuntime: 5ms
  TOTAL: 5ms
-----------------------------
`,
    reason: "missing-timing-event",
  },
  { fault: "duplicate", timingGroup: mainTimings + mainTimings, reason: "invalid-measurements" },
  {
    fault: "unclosed",
    timingGroup: mainTimings.replace("-----------------------------\n", ""),
    reason: "invalid-measurements",
  },
])("rejects a $fault Pi main timing group", async ({ timingGroup, reason }) => {
  const { results } = await profileStartup({
    samples: 1,
    runSample: async (variant) => {
      const sample = scriptedSample(variant);
      return { ...sample, diagnostics: sample.diagnostics.replace(mainTimings, timingGroup).replaceAll("\n", "\r\n") };
    },
  });
  expect(results).toHaveLength(variants.length);
  expect(results).toEqual(
    expect.arrayContaining(variants.map((scenario) => ({ scenario, index: 0, status: "incomplete", reason }))),
  );
});
