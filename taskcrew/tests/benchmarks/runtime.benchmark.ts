import { expect, it } from "vitest";
import { measureDelegation } from "./delegation.js";
import { runScenario } from "./harness.js";
import { measurePreparation } from "./preparation.js";
import { buildReport, type ScenarioOutcome } from "./report.js";
import { measureStartup } from "./startup.js";

it("measures TaskCrew startup, preparation and delegation without a live model", async () => {
  const samples = 5;
  const outcomes: ScenarioOutcome[] = [];
  for (const [id, customInstructions, localExtension] of [
    ["startup", false, false],
    ["startup-instructions", true, false],
    ["startup-local-extension", false, true],
  ] as const) {
    outcomes.push(
      await runScenario(id, (context) => measureStartup(context, { samples, customInstructions, localExtension })),
    );
  }
  for (const agentCount of [1, 10, 50] as const) {
    outcomes.push(
      await runScenario(`preparation-${agentCount}`, (context) => measurePreparation(context, { samples, agentCount })),
    );
  }
  for (const mode of ["foreground", "background"] as const) {
    for (const taskCount of [1, 2, 3] as const) {
      outcomes.push(
        await runScenario(`${mode}-${taskCount}`, (context) =>
          measureDelegation(context, { samples, mode, taskCount, concurrency: 2 }),
        ),
      );
    }
  }
  process.stdout.write(`${JSON.stringify(buildReport(outcomes), null, 2)}\n`);
  expect(outcomes.filter(({ status }) => status !== "success")).toEqual([]);
}, 180_000);
