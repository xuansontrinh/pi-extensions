import { it } from "vitest";
import { runWindowsDiagnostics } from "./windows-diagnostics.js";

it("observes native Windows cleanup", async () => {
  const report = await runWindowsDiagnostics({
    scenario: process.env.WINDOWS_DIAGNOSTICS_SCENARIO,
    repetitions: process.env.WINDOWS_DIAGNOSTICS_REPETITIONS,
  });
  console.log(JSON.stringify(report, null, 2));
});
