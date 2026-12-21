import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createWindowsHost, type LauncherKill, type WindowsHost } from "./support/cleanup-harness.js";
import { assistantEnd, jsonl } from "./support/pi-events.js";
import { isAlive, readPid } from "./support/processes.js";
import { expectUnconfirmedCleanup, hangingAfter, ownershipPi, startRun, suiteTimeout } from "./support/ownership.js";

const mocks = vi.hoisted(() => ({ execFile: vi.fn(), spawn: vi.fn() }));
const { spawn: realSpawn } = await vi.importActual<typeof import("node:child_process")>("node:child_process");

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  ...mocks,
}));

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("Windows cancellation deadline", () => {
  let host: WindowsHost;

  beforeEach(() => {
    host = createWindowsHost(mocks);
  });

  afterEach(() => host.restore());

  async function cancelAfterStartup({
    before,
    atCancel,
    kill,
  }: { before?: () => void; atCancel?: () => void; kill?: LauncherKill } = {}) {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    host.list([1, 0, 1], [200, 1, 9_000_000], [201, 200, 9_000_100]);
    host.jobMembers = [200, 201];
    before?.();
    const launcher = host.launcher(kill);
    const run = host.startRun(launcher);
    launcher.child.stdout.write(jsonl(assistantEnd("Half an answer")));
    await vi.advanceTimersByTimeAsync(10);
    atCancel?.();
    run.cancel();
    await vi.advanceTimersByTimeAsync(10_000);
    return { run, launcher };
  }

  function expectUnconfirmedWithPartialResults(run: Awaited<ReturnType<typeof cancelAfterStartup>>["run"]) {
    expect(run.result).toMatchObject({
      status: "failed",
      partialOutput: "Half an answer",
      usage: { input: 10, output: 5 },
    });
    expect(run.result?.error).toMatch(/may still be running/i);
  }

  async function expectNoLaterWork({ run, launcher }: Awaited<ReturnType<typeof cancelAfterStartup>>) {
    expect(run.result).toBeDefined();
    const before = host.requestCounts();

    host.releaseDelayed();
    launcher.close();
    await vi.advanceTimersByTimeAsync(30_000);

    expect(host.requestCounts()).toEqual(before);
    expect(host.memberKills()).toEqual([]);
  }

  const stallEverything = () => Object.assign(host.stall, { listing: true, taskkill: true, helper: true });

  it("returns failed with the cleanup warning, partial output and usage within 10 seconds when every cleanup operation stalls", async () => {
    const { run } = await cancelAfterStartup({ atCancel: stallEverything });

    expectUnconfirmedWithPartialResults(run);
    expect(host.memberKills()).toEqual([]);
  });

  it("releases the job helper's input and leaves no timer running when every cleanup operation stalls", async () => {
    await cancelAfterStartup({ atCancel: stallEverything });

    expect(host.helpers.map(({ ended }) => ended)).toEqual([true]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("starts no listing, taskkill, job request, kill or signal once the result has returned, even when delayed operations complete", async () => {
    await expectNoLaterWork(await cancelAfterStartup({ atCancel: stallEverything }));
  });

  it("returns failed with the cleanup warning and ends the job helper's input when taskkill and the job termination are refused", async () => {
    const { run } = await cancelAfterStartup({
      before: () => Object.assign(host, { failTaskkill: true, refuseJobTermination: true }),
      kill: "stops",
    });

    expectUnconfirmedWithPartialResults(run);
    expect(host.helpers.map(({ ended }) => ended)).toEqual([true]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("starts nothing more after the result when taskkill and the job termination were refused", async () => {
    await expectNoLaterWork(
      await cancelAfterStartup({
        before: () => Object.assign(host, { failTaskkill: true, refuseJobTermination: true }),
        kill: "stops",
      }),
    );
  });

  it("ends the input of a job helper that never became ready and refuses to be killed, then returns failed with the cleanup warning", async () => {
    const { run } = await cancelAfterStartup({ before: () => (host.stall.ready = true), kill: "stops" });

    expectUnconfirmedWithPartialResults(run);
    expect(host.helpers.map(({ ended }) => ended)).toEqual([true]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("starts nothing more after the result when the job helper never became ready", async () => {
    await expectNoLaterWork(await cancelAfterStartup({ before: () => (host.stall.ready = true), kill: "stops" }));
  });
});

describe.skipIf(process.platform === "win32")(
  "cancellation while the process listing never answers",
  suiteTimeout,
  () => {
    const late: ((error: Error | null, value?: { stdout: string }) => void)[] = [];

    beforeEach(() => {
      late.length = 0;
      mocks.spawn.mockImplementation(realSpawn);
      mocks.execFile.mockImplementation((_file, _args, _options, callback) => late.push(callback));
    });

    async function cancelWithStalledListing() {
      const standIn = await ownershipPi(hangingAfter());
      const signals: unknown[][] = [];
      const realKill = process.kill.bind(process);
      vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
        if (signal !== 0) signals.push([pid, signal]);
        return realKill(pid, signal as NodeJS.Signals);
      });
      const run = await startRun(standIn);
      const piPid = await readPid(join(standIn.dir, "pi.pid"));
      return { result: await run.cancel(), piPid, signals };
    }

    it("returns failed with the cleanup warning, partial output and usage, and stops pi", async () => {
      const { result, piPid } = await cancelWithStalledListing();

      expectUnconfirmedCleanup(result);
      expect(isAlive(piPid)).toBe(false);
    });

    it("starts no listing or signal once the result has returned, even when the late listing arrives", async () => {
      const { piPid, signals } = await cancelWithStalledListing();
      const started = { listings: mocks.execFile.mock.calls.length, spawns: mocks.spawn.mock.calls.length };
      const sent = [...signals];

      for (const callback of late) callback(null, { stdout: `${piPid} 1 ${new Date().toUTCString()}\n` });
      await sleep(1000);

      expect({ listings: mocks.execFile.mock.calls.length, spawns: mocks.spawn.mock.calls.length }).toEqual(started);
      expect(signals).toEqual(sent);
    });
  },
);
