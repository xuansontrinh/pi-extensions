import { readdir } from "node:fs/promises";
import { basename } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isolateTempDir, runWithSignal } from "./support/isolated-run.js";
import { CANCEL_LIMIT_MS, suiteTimeout } from "./support/ownership.js";
import { agentEnd, assistantEnd, jsonl, settled } from "./support/pi-events.js";
import { standInPi } from "./support/stand-in-pi.js";

const pending = vi.hoisted(() => ({
  directories: [] as (() => void)[],
  writes: [] as (() => void)[],
  removals: [] as (() => void)[],
  stallDirectories: false,
  stallWrites: false,
  stallRemovals: false,
}));
const spawned = vi.hoisted(() => ({ count: 0 }));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    spawn: (...args: Parameters<typeof actual.spawn>) => {
      spawned.count += 1;
      return actual.spawn(...args);
    },
  };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    mkdtemp: async (...args: Parameters<typeof actual.mkdtemp>) => {
      const directory = await actual.mkdtemp(...args);
      if (pending.stallDirectories && basename(String(args[0])).startsWith("pi-subagent-"))
        await new Promise<void>((resolve) => pending.directories.push(resolve));
      return directory;
    },
    writeFile: async (...args: Parameters<typeof actual.writeFile>) => {
      if (pending.stallWrites && basename(String(args[0])) === "instructions.md") {
        await new Promise<void>((resolve) => pending.writes.push(resolve));
      }
      return actual.writeFile(...args);
    },
    rm: async (path: Parameters<typeof actual.rm>[0], options?: Parameters<typeof actual.rm>[1]) => {
      if (pending.stallRemovals && basename(String(path)).startsWith("pi-subagent-")) {
        await new Promise<void>((resolve) => pending.removals.push(resolve));
      }
      return actual.rm(path, options);
    },
  };
});

let tempDir: string;

beforeEach(async () => {
  tempDir = await isolateTempDir();
  spawned.count = 0;
});

afterEach(() => {
  pending.directories.splice(0).forEach((release) => release());
  pending.writes.splice(0).forEach((release) => release());
  pending.removals.splice(0).forEach((release) => release());
  pending.stallDirectories = false;
  pending.stallWrites = false;
  pending.stallRemovals = false;
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

const run = async (signal: AbortSignal) =>
  runWithSignal(await standInPi([{ stdout: jsonl(assistantEnd("The answer"), agentEnd(), settled()) }]), signal);

const instructionFiles = async () =>
  (await readdir(tempDir, { recursive: true })).filter((entry) => basename(entry) === "instructions.md");

/** Starts a run whose storing and removal stall, with `stage` already reached when this returns. */
async function startStalledRun(stage: "directories" | "writes") {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  pending.stallDirectories = stage === "directories";
  pending.stallWrites = stage === "writes";
  pending.stallRemovals = true;
  const controller = new AbortController();
  const timing: { returnedAt?: number } = {};
  const running = run(controller.signal).then((result) => {
    timing.returnedAt = Date.now();
    return result;
  });
  await vi.waitFor(() => expect(pending[stage]).toHaveLength(1));
  return { controller, running, timing };
}

describe("cancellation while the instructions are stored", () => {
  it("returns failed within the cancellation deadline and starts no pi when the write stalls and removal stalls", async () => {
    const { controller, running, timing } = await startStalledRun("writes");

    const abortedAt = Date.now();
    controller.abort();
    await vi.advanceTimersByTimeAsync(3100);
    pending.writes.splice(0).forEach((release) => release());
    await vi.advanceTimersByTimeAsync(CANCEL_LIMIT_MS);
    const result = await running;

    expect(result.status).toBe("failed");
    expect(result.error).toMatch(/temporary instructions may remain on disk/i);
    expect(result.error).not.toMatch(/may still be running/i);
    expect(timing.returnedAt! - abortedAt).toBeLessThanOrEqual(8000);
    expect(spawned.count).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["writes", "directories"] as const)(
    "writes no instructions and starts no removal when the %s stage is still stalled at the deadline",
    async (stage) => {
      const { controller, running } = await startStalledRun(stage);

      controller.abort();
      await vi.advanceTimersByTimeAsync(CANCEL_LIMIT_MS);
      const result = await running;
      pending[stage].splice(0).forEach((release) => release());
      await vi.advanceTimersByTimeAsync(CANCEL_LIMIT_MS);

      expect(result.status).toBe("failed");
      expect(pending.writes).toHaveLength(0);
      expect(pending.removals).toHaveLength(0);
      expect(spawned.count).toBe(0);
      expect(await instructionFiles()).toEqual([]);
    },
  );

  it("writes no instructions when the directory is created after cancelling but before the deadline", async () => {
    const { controller, running } = await startStalledRun("directories");

    controller.abort();
    pending.directories.splice(0).forEach((release) => release());
    await vi.advanceTimersByTimeAsync(CANCEL_LIMIT_MS);
    await running;

    expect(await instructionFiles()).toEqual([]);
  });
});

describe("cancellation while a finished run's removal is pending", () => {
  it(
    "returns failed with the answer as partialOutput and the usage within 10 seconds of cancelling",
    suiteTimeout,
    async () => {
      pending.stallRemovals = true;
      const controller = new AbortController();
      const running = run(controller.signal);
      await vi.waitFor(() => expect(pending.removals).toHaveLength(1), { timeout: 10_000, interval: 5 });

      const abortedAt = Date.now();
      controller.abort();
      const result = await running;

      expect(Date.now() - abortedAt).toBeLessThan(CANCEL_LIMIT_MS);
      expect(result).toMatchObject({ status: "failed", partialOutput: "The answer", usage: { input: 10, output: 5 } });
      expect(result.error).toMatch(/temporary instructions may remain on disk/i);
      expect(result.error).not.toMatch(/may still be running/i);
    },
  );
});
