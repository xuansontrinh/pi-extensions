import { measureActivity } from "./activity.js";
import { measureDelegation } from "./delegation.js";
import { runScenario } from "./harness.js";
import { measureHistory } from "./history.js";
import { measureInspector } from "./inspector.js";
import { measurePreparation } from "./preparation.js";
import { buildReport, type ScenarioOutcome } from "./report.js";
import { measureStartup } from "./startup.js";

export async function runBenchmarks(
  runner = runScenario,
): Promise<{ report: ReturnType<typeof buildReport>; exitCode: 0 | 1 }> {
  const samples = 5;
  const outcomes: ScenarioOutcome[] = [];
  async function run(...[scenario, callback]: Parameters<typeof runScenario>) {
    try {
      const outcome = await runner(scenario, callback);
      outcomes.push(
        outcome.scenario === scenario ? outcome : { scenario, status: "failed", reason: "invalid-outcome" },
      );
    } catch {
      outcomes.push({ scenario, status: "failed", reason: "execution-error" });
    }
  }
  for (const [id, customInstructions, localExtension] of [
    ["startup", false, false],
    ["startup-instructions", true, false],
    ["startup-local-extension", false, true],
  ] as const) {
    await run(id, (context) => measureStartup(context, { samples, customInstructions, localExtension }));
  }
  for (const agentCount of [1, 10, 50] as const) {
    await run(`preparation-${agentCount}`, (context) => measurePreparation(context, { samples, agentCount }));
  }
  for (const mode of ["foreground", "background"] as const) {
    for (const taskCount of [1, 2, 3] as const) {
      await run(`${mode}-${taskCount}`, (context) =>
        measureDelegation(context, { samples, mode, taskCount, concurrency: 2 }),
      );
    }
  }
  await run("activity", (context) => measureActivity(context, { samples }));
  for (const size of ["small", "large"] as const) {
    await run(`history-${size}`, (context) => measureHistory(context, { samples, size }));
  }
  await run("inspector", (context) => measureInspector(context, { samples }));

  const report = buildReport(outcomes);
  const exitCode = report.results.every(({ status }) => status === "success") ? 0 : 1;
  return { report, exitCode };
}
