import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, onTestFinished, vi } from "vitest";
import { runAgent } from "../../src/runner.js";
import { assistantEnd, jsonl } from "./pi-events.js";
import { agent } from "./run-agent.js";
import { makeTempDir } from "./temp-dir.js";
import { stubTerminationTool } from "./windows-cleanup.js";

export interface Holder {
  // The command then has no environment variable that could mark it as belonging to the run.
  scrubEnv?: boolean;
  hold?: boolean;
  ignoreTerm?: boolean;
  lingerMs?: number;
}

export type OwnershipStep =
  { stdout: string } | { holder: Holder } | { spawnOnTerm: true } | { ready: true } | { hang: true };

export type RunResult = Awaited<ReturnType<typeof runAgent>>;

export const CANCEL_LIMIT_MS = 10_000;
// Longer than every wait a test makes, so a hang fails an assertion before the test itself times out.
export const suiteTimeout = { timeout: 30_000 };

const partialText = "Half an answer";
export const partialResult = { partialOutput: partialText, usage: { input: 10, output: 5, turns: 1 } };

const fixture = fileURLToPath(new URL("../fixtures/ownership.mjs", import.meta.url));

// The real kill: a test that fails while process.kill is spied must still stop its processes.
const realKill = process.kill.bind(process);

function stopRecordedProcessesOnFinish(dir: string): void {
  onTestFinished(() => {
    for (const name of ["leaf.pid", "intermediate.pid", "pi.pid"]) {
      try {
        realKill(Number.parseInt(readFileSync(join(dir, name), "utf8"), 10), "SIGKILL");
      } catch {
        // The pid file was never written or the process already exited.
      }
    }
  });
}

export const hangingAfter = (...steps: OwnershipStep[]): OwnershipStep[] => [
  { stdout: jsonl(assistantEnd(partialText)) },
  ...steps,
  { ready: true },
  { hang: true },
];

// A `holder` step returns only after the command's parent has exited, so the command outlives it.
export async function ownershipPi(steps: OwnershipStep[]) {
  const dir = await makeTempDir();
  stopRecordedProcessesOnFinish(dir);
  const scenario = join(dir, "scenario.json");
  await writeFile(scenario, JSON.stringify({ steps }));
  return {
    dir,
    pi: { command: process.execPath, args: [fixture, scenario] },
    readyFile: join(dir, "ready"),
    leafPidFile: join(dir, "leaf.pid"),
  };
}

export type OwnershipPi = Awaited<ReturnType<typeof ownershipPi>>;

export async function startRun({ dir, pi, readyFile }: OwnershipPi) {
  const controller = new AbortController();
  onTestFinished(() => controller.abort());
  const running = runAgent({
    agent,
    task: "Review the diff",
    resolved: { model: undefined, thinkingLevel: undefined, tools: [] },
    cwd: dir,
    pi,
    signal: controller.signal,
  });
  await vi.waitFor(() => expect(existsSync(readyFile)).toBe(true), { timeout: 10_000, interval: 5 });
  return {
    async cancel(): Promise<RunResult> {
      controller.abort();
      let timer: NodeJS.Timeout | undefined;
      const limit = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error(`runAgent returned no result ${CANCEL_LIMIT_MS} ms after cancellation`)),
          CANCEL_LIMIT_MS,
        );
      });
      try {
        return await Promise.race([running, limit]);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

export async function startUnrelatedProcess(): Promise<string> {
  const dir = await makeTempDir();
  stopRecordedProcessesOnFinish(dir);
  spawn(process.execPath, [fixture, "leaf", dir, "false"], { detached: true, stdio: "ignore" }).unref();
  return join(dir, "leaf.pid");
}

// Windows has no signals, so there the termination tool fails instead. Call this before isolating the temp dir:
// the Windows stand-in is created inside it.
export async function refuseTermination(
  { dir, leafPidFile }: OwnershipPi,
  signals: NodeJS.Signals[] = ["SIGTERM", "SIGKILL"],
): Promise<void> {
  if (process.platform === "win32") return stubTerminationTool("fails", join(dir, "termination-finished"));
  const leafPid = () => (existsSync(leafPidFile) ? Number.parseInt(readFileSync(leafPidFile, "utf8"), 10) : Number.NaN);
  vi.spyOn(process, "kill").mockImplementation((target, signal) => {
    if (Math.abs(target) === leafPid() && signals.includes(signal as NodeJS.Signals)) {
      throw Object.assign(new Error("operation not permitted"), { code: "EPERM" });
    }
    return realKill(target, signal as NodeJS.Signals);
  });
}

export function expectCancelled(result: RunResult): void {
  expect(result).toMatchObject({ status: "cancelled", ...partialResult });
  expect(result.output).toBeUndefined();
}

export function expectUnconfirmedCleanup(result: RunResult): void {
  expect(result).toMatchObject({ status: "failed", ...partialResult });
  expect(result.error).toMatch(/may still be running/i);
  expect(result.output).toBeUndefined();
}
