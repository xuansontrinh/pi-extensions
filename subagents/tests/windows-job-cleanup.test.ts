import type { ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ownedLaunch, trackOwnership } from "../src/process-ownership.js";
import { terminateProcessTree } from "../src/process-tree.js";
import {
  createWindowsHost,
  decodedScript,
  marker,
  type LauncherKill,
  type WindowsHost,
} from "./support/cleanup-harness.js";

const mocks = vi.hoisted(() => ({ execFile: vi.fn(), spawn: vi.fn() }));
const { spawn: realSpawn } = await vi.importActual<typeof import("node:child_process")>("node:child_process");

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  ...mocks,
}));

/** The launcher (200) has a child (201) in its tree; 370 is a job member whose parent exited unseen. */
async function trackedJob(host: WindowsHost, kill?: LauncherKill) {
  host.list([1, 0, 1], [200, 1, 9_000_000], [201, 200, 9_000_100]);
  host.jobMembers = [200, 201, 370];
  const launcher = host.launcher(kill);
  const owned = trackOwnership(launcher.child, marker);
  await vi.waitFor(() => expect(new Set(owned.recorded)).toEqual(new Set([200, 201, 370])));
  return { launcher, owned };
}

describe("simulated Windows host", () => {
  let host: WindowsHost;

  beforeEach(() => {
    host = createWindowsHost(mocks);
  });

  afterEach(() => host.restore());

  describe("termination through the job", () => {
    it("stops the launcher with taskkill and then the remaining members through the job", async () => {
      const { launcher, owned } = await trackedJob(host);

      await terminateProcessTree(launcher.child, undefined, owned);

      expect(host.calls).toEqual(["taskkill 200", "job terminate"]);
      expect(host.jobMembers).toEqual([]);
    });

    it("asks the helper only for the exact terminate request, once", async () => {
      const { launcher, owned } = await trackedJob(host);

      await terminateProcessTree(launcher.child, undefined, owned);

      expect(host.helpers.flatMap(({ rejected }) => rejected)).toEqual([]);
      expect(
        host.helpers.flatMap(({ requests }) => requests).filter((request) => request === "terminate"),
      ).toHaveLength(1);
    });

    it("targets no job member individually, by signal or by taskkill", async () => {
      const { launcher, owned } = await trackedJob(host);

      await terminateProcessTree(launcher.child, undefined, owned);

      expect(host.memberKills()).toEqual([]);
    });

    it("keeps the taskkill failure and still stops the job members", async () => {
      host.failTaskkill = true;
      const { launcher, owned } = await trackedJob(host, "stops");

      await expect(terminateProcessTree(launcher.child, undefined, owned)).rejects.toThrow(
        /taskkill exited with code 1/,
      );

      expect(host.calls).toEqual(["taskkill 200", "job terminate"]);
      expect(host.jobMembers).toEqual([]);
      expect(host.memberKills()).toEqual([]);
    });

    it("does not target an unrelated process that took over the pid of a member", async () => {
      host.failTaskkill = true;
      const { launcher, owned } = await trackedJob(host, "stops");
      host.beforeTaskkill = () => {
        host.jobMembers = [];
        host.list([1, 0, 1], [201, 1, 9_500_000]);
      };

      await expect(terminateProcessTree(launcher.child, undefined, owned)).rejects.toThrow(
        /taskkill exited with code 1/,
      );

      expect(host.memberKills()).toEqual([]);
      expect(host.listing).toContainEqual([201, 1, 9_500_000]);
    });

    it("stops the job members although the process listing fails", async () => {
      const { launcher, owned } = await trackedJob(host);
      host.listingFails = true;

      await terminateProcessTree(launcher.child, undefined, owned).catch(() => undefined);

      expect(host.calls).toContain("job terminate");
      expect(host.jobMembers).toEqual([]);
      expect(host.memberKills()).toEqual([]);
    });

    it("stops the job members although the process listing never answers", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      host.stall.listing = true;
      host.jobMembers = [200, 201];
      const launcher = host.launcher();
      const owned = trackOwnership(launcher.child, marker);
      await vi.advanceTimersByTimeAsync(10);

      const settled = terminateProcessTree(launcher.child, undefined, owned).catch(() => undefined);
      await vi.advanceTimersByTimeAsync(5000);

      expect(host.calls).toContain("job terminate");
      expect(host.jobMembers).toEqual([]);
      await vi.advanceTimersByTimeAsync(5000);
      await settled;
      expect(host.memberKills()).toEqual([]);
    });
  });

  describe("job helper", () => {
    it("opens the job it can terminate", () => {
      trackOwnership(host.launcher().child, marker).stop();

      const [, args] = mocks.spawn.mock.calls.find(([command]) => String(command).endsWith("powershell.exe")) ?? [];

      const script = decodedScript(args as string[]);

      expect(script).toContain("OpenJobObject");
      expect(script).toContain("TerminateJobObject");
    });
  });

  describe("cancellation of a run", () => {
    it("returns cancelled once the job has stopped the members taskkill left behind", async () => {
      host.list([1, 0, 1], [200, 1, 9_000_000], [201, 200, 9_000_100]);
      host.jobMembers = [200, 201, 370];
      const run = host.startRun(host.launcher());
      await vi.waitFor(() => expect(host.helpers[0]?.requests.length).toBeGreaterThan(0));

      run.cancel();

      expect(await run.running).toMatchObject({ status: "cancelled" });
      expect(host.calls).toEqual(["taskkill 200", "job terminate"]);
      expect(host.memberKills()).toEqual([]);
      expect(host.helpers.flatMap(({ rejected }) => rejected)).toEqual([]);
      expect(host.helpers.map(({ ended }) => ended)).toEqual([true]);
    });

    it("returns failed with the cleanup warning when taskkill fails, even though the job stops the members", async () => {
      host.failTaskkill = true;
      host.list([1, 0, 1], [200, 1, 9_000_000], [201, 200, 9_000_100]);
      host.jobMembers = [200, 201, 370];
      const run = host.startRun(host.launcher("stops"));
      await vi.waitFor(() => expect(host.helpers[0]?.requests.length).toBeGreaterThan(0));

      run.cancel();

      const result = await run.running;
      expect(result.status).toBe("failed");
      expect(result.error).toMatch(/may still be running.*taskkill exited with code 1/is);
      expect(host.calls).toEqual(["taskkill 200", "job terminate"]);
      expect(host.jobMembers).toEqual([]);
      expect(host.memberKills()).toEqual([]);
    });
  });
});

describe.skipIf(process.platform !== "win32")("native Windows job helper", { timeout: 120_000 }, () => {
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

  function spawnHelper() {
    const helper = realSpawn("powershell.exe", helperArgs, { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
    started.push(helper);
    const lines = createInterface({ input: helper.stdout })[Symbol.asyncIterator]();
    return {
      next: async () => (await lines.next()).value as string | undefined,
      ask: async (request: string) => {
        helper.stdin.write(`${request}\n`);
        return (await lines.next()).value as string | undefined;
      },
    };
  }

  async function launchedJob() {
    const name = `native-${process.pid}-${Date.now()}`;
    const launch = ownedLaunch(process.execPath, ["-e", "setTimeout(() => {}, 120000)"], name);
    const launcher = realSpawn(launch.command, launch.args, {
      env: { ...process.env, ...launch.env },
      stdio: "ignore",
      windowsHide: true,
    });
    started.push(launcher);
    trackOwnership(launcher, name).stop();
    await vi.waitFor(() => expect(helperArgs.length).toBeGreaterThan(0));
    return launcher;
  }

  const exited = (child: ChildProcess) => child.exitCode !== null || child.signalCode !== null;

  it("rejects every unexpected request without terminating the job and ends it on an exact terminate request", async () => {
    const launcher = await launchedJob();

    for (const request of ["bogus", "terminate now", "members terminate", "terminated", "terminat"]) {
      const unknown = spawnHelper();
      expect(await unknown.next()).toBe("ready");
      expect(await unknown.ask(request)).toMatch(/^error /);
      expect(exited(launcher)).toBe(false);
    }

    const exact = spawnHelper();
    expect(await exact.next()).toBe("ready");
    expect(await exact.ask("members")).toContain(String(launcher.pid));
    expect(await exact.ask("terminate")).toBe("terminated");
    await vi.waitFor(() => expect(exited(launcher)).toBe(true), { timeout: 15_000 });
  });
});
