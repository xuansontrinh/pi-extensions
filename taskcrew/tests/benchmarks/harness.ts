import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { makeDisposableTempDir } from "../support/temp-dir.js";
import { assertScenario, sanitizeOutcome, type Scenario, type ScenarioOutcome, type ScenarioResult } from "./report.js";

type Cleanup = () => void | Promise<void>;

export interface ScenarioContext {
  cwd: string;
  agentDir: string;
  signal: AbortSignal;
  onCleanup: (cleanup: Cleanup) => void;
}

export async function runScenario(
  scenario: Scenario,
  callback: (context: ScenarioContext) => ScenarioResult | Promise<ScenarioResult>,
): Promise<ScenarioOutcome> {
  assertScenario(scenario);
  const controller = new AbortController();
  const cleanups: Cleanup[] = [];
  let outcome: ScenarioOutcome;
  try {
    const { dir, remove } = await makeDisposableTempDir();
    cleanups.push(remove);
    const cwd = join(dir, "project");
    const agentDir = join(dir, "profile");
    await mkdir(cwd);
    await mkdir(agentDir);
    const result = await callback({
      cwd,
      agentDir,
      signal: controller.signal,
      onCleanup: (cleanup) => void cleanups.push(cleanup),
    });
    outcome = sanitizeOutcome(scenario, result);
  } catch {
    outcome = { scenario, status: "failed", reason: "execution-error" };
  } finally {
    controller.abort();
    for (let cleanup = cleanups.pop(); cleanup; cleanup = cleanups.pop()) {
      try {
        await cleanup();
      } catch {
        outcome = { scenario, status: "failed", reason: "cleanup-error" };
      }
    }
  }
  return outcome;
}
