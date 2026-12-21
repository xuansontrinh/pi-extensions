import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { terminateProcessTree } from "../src/process-tree.js";
import { isolateTempDir, runWithSignal } from "./support/isolated-run.js";
import { assistantEnd, jsonl } from "./support/pi-events.js";
import { standInPi } from "./support/stand-in-pi.js";

const realKill = process.kill.bind(process);

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function refuseSignals(pid: number) {
  vi.spyOn(process, "kill").mockImplementation((target, signal) => {
    if (Math.abs(target) !== pid || signal === 0) return realKill(target, signal as NodeJS.Signals);
    throw Object.assign(new Error("operation not permitted"), { code: "EPERM" });
  });
}

async function startChild(lifetimeMs: number) {
  const child = spawn(process.execPath, ["-e", `setTimeout(() => {}, ${lifetimeMs})`], {
    detached: true,
    stdio: "ignore",
  });
  await once(child, "spawn");
  const pid = child.pid!;
  refuseSignals(pid);
  return { child, stop: () => realKill(pid, "SIGKILL") };
}

describe.skipIf(process.platform === "win32")("terminateProcessTree when the system refuses every signal", () => {
  it("still rejects when the child exits on its own after the refusals", async () => {
    const { child } = await startChild(800);

    await expect(terminateProcessTree(child)).rejects.toThrow(/operation not permitted/);
  });

  it("rejects once the confirmation time has run out when the child stays alive", async () => {
    const { child, stop } = await startChild(60_000);
    const started = Date.now();

    try {
      await expect(terminateProcessTree(child)).rejects.toThrow(/could not confirm.*operation not permitted/);
      expect(Date.now() - started).toBeLessThan(8000);
    } finally {
      stop();
    }
  }, 15_000);
});

describe.skipIf(process.platform === "win32")("runAgent when the system refuses every signal", () => {
  it("returns failed with the cleanup warning, partial output and a clean temp dir while the child stays alive", async () => {
    const standIn = await standInPi([
      { stdout: jsonl(assistantEnd("Half an answer")) },
      { ready: true },
      { hang: true },
    ]);
    const tmp = await isolateTempDir();
    const controller = new AbortController();
    const running = runWithSignal(standIn, controller.signal);
    await vi.waitFor(() => expect(existsSync(standIn.readyFile)).toBe(true), { timeout: 10_000, interval: 5 });
    const { pid } = await standIn.readInvocation();
    refuseSignals(pid);
    const started = Date.now();

    controller.abort();
    const result = await running;

    expect(Date.now() - started).toBeLessThan(10_000);
    expect(result).toMatchObject({ status: "failed", partialOutput: "Half an answer" });
    expect(result.error).toMatch(/may still be running.*operation not permitted/is);
    expect(await readdir(tmp)).toEqual([]);
    realKill(pid, "SIGKILL");
  }, 20_000);
});
