import { it } from "vitest";
import { measureActivity } from "./benchmarks/activity.js";
import { expectScriptedMeasurements } from "./support/scripted-benchmark.js";

it("reports separate in-memory activity processing and rendering timings for every sample", async () => {
  await expectScriptedMeasurements(
    measureActivity,
    { samples: 2 },
    {
      activityProcessing: [8.5, 3],
      activityRendering: [2, 6],
    },
  );
});
