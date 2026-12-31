import { existsSync } from "node:fs";
import { expect, onTestFinished, vi } from "vitest";
import { runAgent, type RunOptions } from "../../src/runner.js";
import type { AgentDefinition } from "../../src/types.js";
import { standInPi, type Step } from "./stand-in-pi.js";

export const agent: AgentDefinition = {
  name: "reviewer",
  description: "Reviews changes",
  instructions: "Review carefully and report findings.",
  source: "global",
  filePath: "/agents/reviewer.md",
};

export type StandIn = Awaited<ReturnType<typeof standInPi>>;

export const runOptions = (
  { dir, pi }: Pick<StandIn, "dir" | "pi">,
  overrides: Partial<RunOptions> = {},
): RunOptions => ({
  agent,
  task: "Review the diff",
  resolved: { model: undefined, thinkingLevel: undefined, tools: [] },
  cwd: dir,
  pi,
  ...overrides,
});

/** A session that a history store can give. Nothing creates its files. */
export const fakeHistorySession = () => ({
  file: "unused.jsonl",
  record: "unused.record",
  usedBy: vi.fn(),
  complete: vi.fn(async () => {}),
});

function startTrackedRun(standIn: Pick<StandIn, "dir" | "pi">, overrides: Omit<Partial<RunOptions>, "signal"> = {}) {
  const controller = new AbortController();
  const running = runAgent(runOptions(standIn, { ...overrides, signal: controller.signal }));
  // A test timeout can interrupt startup before the child records its pid. Drain the run before removing its directory.
  void running.catch(() => undefined);
  onTestFinished(async () => {
    controller.abort();
    await running;
  });
  return { running, abort: () => controller.abort() };
}

export async function runToEnd(steps: Step[]) {
  return startTrackedRun(await standInPi(steps)).running;
}

/** Starts a run whose child has a `ready` step, and returns once the child has reached it. */
export async function startUntilReady(
  standIn: Pick<StandIn, "dir" | "pi" | "readyFile">,
  overrides: Omit<Partial<RunOptions>, "signal"> = {},
) {
  const run = startTrackedRun(standIn, overrides);
  await vi.waitFor(() => expect(existsSync(standIn.readyFile)).toBe(true), { timeout: 10_000, interval: 5 });
  return run;
}

export async function cancelOnceReady(standIn: StandIn) {
  const { running, abort } = await startUntilReady(standIn);
  abort();
  return running;
}
