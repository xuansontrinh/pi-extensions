import { existsSync } from "node:fs";
import { expect, vi } from "vitest";
import { runAgent } from "../../src/runner.js";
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

const runOptions = (standIn: StandIn) => ({
  agent,
  task: "Review the diff",
  resolved: { model: undefined, thinkingLevel: undefined, tools: [] },
  cwd: standIn.dir,
  pi: standIn.pi,
});

export async function runToEnd(steps: Step[]) {
  return runAgent(runOptions(await standInPi(steps)));
}

export async function cancelOnceReady(standIn: StandIn) {
  const controller = new AbortController();
  const running = runAgent({ ...runOptions(standIn), signal: controller.signal });
  await vi.waitFor(() => expect(existsSync(standIn.readyFile)).toBe(true), { timeout: 10_000, interval: 5 });
  controller.abort();
  return running;
}
