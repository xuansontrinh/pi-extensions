import { it } from "vitest";
import { measureInspector } from "./benchmarks/inspector.js";
import { expectScriptedMeasurements } from "./support/scripted-benchmark.js";

it("reports separate in-memory inspector opening, navigation and history refresh timings for every sample", async () => {
  await expectScriptedMeasurements(
    measureInspector,
    { samples: 2 },
    {
      inspectorOpen: [17, 8],
      inspectorNavigation: [0.5, 3],
      inspectorRefresh: [2, 5],
    },
  );
});
