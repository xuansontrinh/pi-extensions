import { it } from "vitest";
import { measureHistory } from "./benchmarks/history.js";
import { expectScriptedMeasurements } from "./support/scripted-benchmark.js";

it.each([
  { size: "small", historyRead: [4, 2], historyWrite: [1, 3], historyCleanup: [5, 6] },
  { size: "large", historyRead: [12, 9], historyWrite: [10, 11], historyCleanup: [7, 8] },
] as const)("reports separate read, write and cleanup timings for $size histories", async ({ size, ...metrics }) => {
  await expectScriptedMeasurements(measureHistory, { samples: 2, size }, metrics);
});
