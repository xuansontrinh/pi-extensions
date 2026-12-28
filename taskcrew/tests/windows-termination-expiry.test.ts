import type { ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ownedLaunch, trackOwnership } from "../src/process-ownership.js";
import { createWindowsHost, decodedScript, type WindowsHost } from "./support/cleanup-harness.js";
import { assistantEnd, jsonl } from "./support/pi-events.js";

const mocks = vi.hoisted(() => ({ execFile: vi.fn(), spawn: vi.fn() }));
const { spawn: realSpawn } = await vi.importActual<typeof import("node:child_process")>("node:child_process");

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  ...mocks,
}));

const CANCEL_LIMIT_MS = 10_000;
const SHARED_DEADLINE_MS = 8000;

// The simulated helper cannot enforce permission, since that runs in PowerShell: only the native suite can show a late
// terminate request being refused. These tests cover what the parent does around a helper that stalls.
describe("simulated Windows helper that stalls once asked to terminate", () => {
  let host: WindowsHost;

  beforeEach(() => {
    host = createWindowsHost(mocks);
    Object.defineProperty(host.stall, "helper", {
      get: () => host.helpers.some(({ requests }) => requests.includes("terminate")),
    });
  });

  afterEach(() => host.restore());

  async function cancelAfterProbe() {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    host.list([1, 0, 1], [200, 1, 9_000_000], [201, 200, 9_000_100]);
    host.jobMembers = [200, 201];
    const launcher = host.launcher();
    const run = host.startRun(launcher);
    launcher.child.stdout.write(jsonl(assistantEnd("Half an answer")));
    await vi.advanceTimersByTimeAsync(10);
    const timing = { cancelledAt: Date.now(), returnedAt: undefined as number | undefined };
    void run.running.then(() => (timing.returnedAt = Date.now()));
    run.cancel();
    await vi.advanceTimersByTimeAsync(CANCEL_LIMIT_MS);
    return { run, launcher, timing };
  }

  it("returns failed with the cleanup warning, partial output and usage within 10 seconds when the helper stalls and refuses to stop", async () => {
    const { run, timing } = await cancelAfterProbe();

    expect(run.result).toMatchObject({
      status: "failed",
      partialOutput: "Half an answer",
      usage: { input: 10, output: 5 },
    });
    expect(run.result?.error).toMatch(/may still be running/i);
    expect(timing.returnedAt! - timing.cancelledAt).toBeLessThanOrEqual(CANCEL_LIMIT_MS);
  });

  it("ends the stalled helper's input and leaves no timer running", async () => {
    await cancelAfterProbe();

    expect(host.helpers.map(({ ended }) => ended)).toEqual([true]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("asks only the exact members and terminate commands, and asks to terminate after the probe", async () => {
    await cancelAfterProbe();

    const [helper] = host.helpers;
    expect(helper?.rejected).toEqual([]);
    expect(helper?.requests[0]).toBe("members");
    expect(helper?.requests).toContain("terminate");
  });

  it("starts no request, listing, spawn, kill or signal once the result has returned, even when delayed replies and the launcher exit arrive", async () => {
    const { run, launcher } = await cancelAfterProbe();
    expect(run.result).toBeDefined();
    // The helper finishing its own pending request is not work the runner starts, so job terminations stay out of it.
    const startedByRunner = () => ({
      ...host.requestCounts(),
      calls: host.calls.filter((call) => call.startsWith("taskkill")),
    });
    const before = startedByRunner();

    host.releaseDelayed();
    launcher.close();
    await vi.advanceTimersByTimeAsync(30_000);

    expect(startedByRunner()).toEqual(before);
    expect(host.memberKills()).toEqual([]);
  });
});

describe.skipIf(process.platform !== "win32")("native Windows job helper permission", { timeout: 60_000 }, () => {
  const started: ChildProcess[] = [];
  let helperArgs: string[] = [];

  beforeEach(() => {
    helperArgs = [];
    mocks.spawn.mockReset();
    mocks.execFile.mockReset();
    mocks.execFile.mockImplementation((_file, _args, _options, callback) => callback(new Error("listing skipped")));
    mocks.spawn.mockImplementation((command: string, args: string[], options: object) => {
      if (decodedScript(args).includes("PiJob")) helperArgs = args;
      return realSpawn(command, args, options);
    });
  });

  afterEach(() => {
    for (const child of started.splice(0)) child.kill();
  });

  function startHelper() {
    const helper = realSpawn("powershell.exe", helperArgs, { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
    started.push(helper);
    const lines = createInterface({ input: helper.stdout })[Symbol.asyncIterator]();
    const next = async () => (await lines.next()).value as string | undefined;
    return {
      next,
      ask: async (request: string) => {
        helper.stdin.write(`${request}\n`);
        return next();
      },
    };
  }

  it("refuses a terminate request that arrives after the shared deadline has passed since its membership probe, and leaves the job running", async () => {
    const name = `native-expiry-${process.pid}-${Date.now()}`;
    const launch = ownedLaunch(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], name);
    const launcher = realSpawn(launch.command, launch.args, {
      env: { ...process.env, ...launch.env },
      stdio: "ignore",
      windowsHide: true,
    });
    started.push(launcher);
    trackOwnership(launcher, name).stop();
    await vi.waitFor(() => expect(helperArgs.length).toBeGreaterThan(0));

    const stalled = startHelper();
    expect(await stalled.next()).toBe("ready");
    expect(await stalled.ask("members")).toContain(String(launcher.pid));
    await sleep(SHARED_DEADLINE_MS + 1000);

    expect(await stalled.ask("terminate")).toMatch(/^error /);

    const prompt = startHelper();
    expect(await prompt.next()).toBe("ready");
    expect(await prompt.ask("members")).toContain(String(launcher.pid));
    expect(launcher.exitCode).toBeNull();
    expect(await prompt.ask("terminate")).toBe("terminated");
    await vi.waitFor(() => expect(launcher.exitCode !== null || launcher.signalCode !== null).toBe(true), {
      timeout: 15_000,
    });
  });
});
