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

export async function openScenario(
  signal: AbortSignal,
  onCleanup: (cleanup: Cleanup) => void,
): Promise<ScenarioContext> {
  const { dir, remove } = await makeDisposableTempDir();
  onCleanup(remove);
  const cwd = join(dir, "project");
  const agentDir = join(dir, "profile");
  await mkdir(cwd);
  await mkdir(agentDir);
  return { cwd, agentDir, signal, onCleanup };
}

export async function cleanScenario(cleanups: Cleanup[]): Promise<boolean> {
  let cleaned = true;
  for (let cleanup = cleanups.pop(); cleanup; cleanup = cleanups.pop()) {
    try {
      await cleanup();
    } catch {
      cleaned = false;
    }
  }
  return cleaned;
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
    const context = await openScenario(controller.signal, (cleanup) => void cleanups.push(cleanup));
    const result = await callback(context);
    outcome = sanitizeOutcome(scenario, result);
  } catch {
    outcome = { scenario, status: "failed", reason: "execution-error" };
  } finally {
    controller.abort();
    if (!(await cleanScenario(cleanups))) outcome = { scenario, status: "failed", reason: "cleanup-error" };
  }
  return outcome;
}
