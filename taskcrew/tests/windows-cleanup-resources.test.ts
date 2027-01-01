import type { ChildProcess } from "node:child_process";
import { fstatSync, openSync, writeFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { setImmediate as nextTurn, setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { INSTRUCTIONS_READY, readPipeRecord } from "../src/instruction-pipe.js";
import { ownedLaunch, releaseLaunch, trackOwnership } from "../src/process-ownership.js";
import { runAgent } from "../src/runner.js";
import { leaseOf } from "../src/windows-scratch-lease.js";
import { compilerScratchArea } from "../src/windows-scratch.js";
import { createWindowsHost, decodedScript, type WindowsHost } from "./support/cleanup-harness.js";
import { isolateTempDir } from "./support/isolated-run.js";
import { agentEnd, assistantEnd, jsonl, sessionHeader, settled } from "./support/pi-events.js";
import { runOptions } from "./support/run-agent.js";
import { makeTempDir, writeFileIn } from "./support/temp-dir.js";

const mocks = vi.hoisted(() => ({ execFile: vi.fn(), spawn: vi.fn() }));
const removal = vi.hoisted(() => ({ refusals: 0, attempts: 0, stalls: false, stalled: [] as (() => void)[] }));

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  ...mocks,
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, openSync: vi.fn(actual.openSync) };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    unlink: async (path: string) => {
      if (basename(dirname(dirname(path))) === "pi-subagents-compiler") {
        if (++removal.attempts <= removal.refusals)
          throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
        // Kept, because Node ends the process when it collects the directory handle of a forgotten removal.
        if (removal.stalls)
          return new Promise<void>((resolve) => removal.stalled.push(() => resolve(actual.unlink(path))));
      }
      return actual.unlink(path);
    },
  };
});

const marker = "0b7c";
const compilerDirIn = (args: string[]) => /\$compilerDir = '(.+)'/.exec(decodedScript(args))?.[1];

describe("resources of the simulated Windows launcher and job helper", { timeout: 15_000 }, () => {
  let host: WindowsHost;
  let area: string;

  beforeEach(async () => {
    vi.stubEnv("LOCALAPPDATA", await makeTempDir());
    area = compilerScratchArea();
    Object.assign(removal, { refusals: 0, attempts: 0, stalls: false });
    host = createWindowsHost(mocks);
  });

  afterEach(async () => {
    host.restore();
    vi.unstubAllEnvs();
    const stalled = removal.stalled.splice(0);
    stalled.forEach((resume) => resume());
    // A stalled removal holds the directory open, so the temp directory can go only once it has finished.
    if (stalled.length > 0) await vi.waitFor(async () => expect(await readdir(area)).toEqual([]));
  });

  /** Starts a run whose helper exits once its input ends, once it is killed, or only when the test says so. */
  function startRun(helperExitsOn: "end" | "kill" | "nothing") {
    const launcher = host.launcher();
    const run = host.startRun(launcher);
    const helper = mocks.spawn.mock.results.at(-1)?.value as ChildProcess;
    const exitHelper = () => void setImmediate(() => helper.emit("exit", 0, null));
    const end = helper.stdin!.end.bind(helper.stdin);
    const kill = helper.kill.bind(helper);
    Object.assign(helper, {
      pid: 300,
      kill: () => {
        if (helperExitsOn === "kill") exitHelper();
        return kill();
      },
    });
    Object.assign(helper.stdin!, {
      end: () => {
        if (helperExitsOn === "end") exitHelper();
        end();
      },
    });
    return {
      exitHelper,
      compilerDirs: mocks.spawn.mock.calls.map(([, args]) => compilerDirIn(args)),
      finish: async (outcome: string) => {
        await vi.waitFor(() => expect(host.helpers[0]?.requests.length).toBeGreaterThan(0));
        if (outcome === "cancelled") run.cancel();
        else {
          const { id } = await readPipeRecord(launcher.child.stdin);
          launcher.child.stdout.write(
            jsonl(
              sessionHeader,
              { type: "entry_appended", entry: { customType: INSTRUCTIONS_READY, data: id } },
              assistantEnd("The answer"),
              agentEnd(),
              settled(),
            ),
          );
          launcher.close();
        }
        return run.running;
      },
      result: () => run.result,
    };
  }

  it.each(["completed", "cancelled"])("returns a %s run only once the job helper has exited", async (outcome) => {
    const run = startRun("nothing");
    const finished = run.finish(outcome);
    await vi.waitFor(() => expect(host.helpers[0]?.ended).toBe(true));
    await sleep(50);
    expect(run.result()).toBeUndefined();

    run.exitHelper();

    expect(await finished).toMatchObject({ status: outcome });
    expect(host.helpers[0]?.killAttempts).toBe(0);
  });

  it("kills a job helper that lingers after its input ended", async () => {
    expect(await startRun("kill").finish("cancelled")).toMatchObject({ status: "cancelled" });
    expect(host.helpers[0]?.killAttempts).toBe(1);
  });

  it("returns a cancelled run as failed when the job helper never exits", async () => {
    const result = await startRun("nothing").finish("cancelled");

    expect(result.status).toBe("failed");
    expect(result.error).toMatch(/job helper did not exit/);
  });

  const unconfirmed = {
    "the job helper never exits": () => startRun("nothing"),
    "the compiler directory cannot be removed": () => {
      removal.refusals = Number.POSITIVE_INFINITY;
      return startRun("end");
    },
    "the removal of the compiler directory stalls": () => {
      removal.stalls = true;
      return startRun("end");
    },
  };

  it.each(Object.keys(unconfirmed) as (keyof typeof unconfirmed)[])(
    "returns a completed run as failed, with its whole reply and usage, when %s",
    async (reason) => {
      const result = await unconfirmed[reason]().finish("completed");

      expect(result).toMatchObject({
        status: "failed",
        partialOutput: "The answer",
        usage: { input: 10, output: 5, turns: 1 },
      });
      expect(result.output).toBeUndefined();
      expect(result.error).toMatch(/clean up after the Windows launcher/);
      expect(result.error).not.toMatch(/instructions|may still be running/);
    },
  );

  it.each(["completed", "cancelled"])(
    "removes the one compiler directory of a %s run, although it is busy at first, and nothing else",
    async (outcome) => {
      const run = startRun("end");
      const [launcherDir, helperDir] = run.compilerDirs;
      expect(helperDir).toBe(launcherDir);
      expect(dirname(launcherDir!)).toBe(area);
      await writeFileIn(launcherDir!, "abc/abc.dll", "");
      await writeFileIn(area, "other/abc.dll", "");
      removal.refusals = 1;

      expect(await run.finish(outcome)).toMatchObject({ status: outcome });
      expect(await readdir(area)).toEqual(["other"]);
    },
  );

  it("cleans up files left by the periodic listing without redirecting the launcher or job helper", async () => {
    const tmp = await isolateTempDir();
    // Vitest restores stubs by spelling, but Windows treats TEMP and Temp as one key.
    if (process.env.Temp !== tmp) vi.stubEnv("Temp", tmp);
    const list = mocks.execFile.getMockImplementation()!;
    mocks.execFile.mockImplementationOnce((file, args, options, callback) => {
      writeFileSync(join(options.env.TEMP, "__PSScriptPolicyTest_listing.ps1"), "");
      return list(file, args, options, callback);
    });
    const run = startRun("end");
    const [directory] = run.compilerDirs;
    const env = mocks.execFile.mock.calls[0]![2].env;
    const tempVariables = Object.fromEntries(Object.entries(env).filter(([key]) => /^(?:TEMP|TMP|TMPDIR)$/i.test(key)));

    expect(tempVariables).toEqual({ TEMP: directory, TMP: directory, TMPDIR: directory });
    expect(mocks.spawn.mock.calls[0]![2].env.TEMP).toBe(tmp);
    expect(mocks.spawn.mock.calls[1]![2].env).toBeUndefined();
    expect(await run.finish("cancelled")).toMatchObject({ status: "cancelled" });
    expect(await readdir(tmp)).toEqual([]);
    expect(await readdir(area)).toEqual([]);
  });

  it("keeps the scratch lease of an aborted periodic listing until the listing closes", async () => {
    const launch = ownedLaunch("pi", [], marker);
    const { directory } = launch.scratch!;
    const listing = host.holdNextListing();
    const owned = trackOwnership(host.launcher().child, undefined, directory);
    const lease = vi.mocked(openSync).mock.results.at(-1)!.value;
    const { signal } = mocks.execFile.mock.calls[0]![2];

    try {
      try {
        expect(openSync).toHaveBeenLastCalledWith(leaseOf(directory), "r");
        expect(signal.aborted).toBe(false);
        owned.stop();
        expect(signal.aborted).toBe(true);
        await nextTurn();
        expect(fstatSync(lease).isFile()).toBe(true);
      } finally {
        owned.stop();
        listing.emit("close", null, "SIGTERM");
      }
      expect(() => fstatSync(lease)).toThrow(expect.objectContaining({ code: "EBADF" }));
    } finally {
      await releaseLaunch(launch, owned, 3_000);
    }
  });

  it("reports a compiler directory it cannot remove, but not as instructions, and stops trying once it returns", async () => {
    removal.refusals = Number.POSITIVE_INFINITY;

    const result = await startRun("end").finish("cancelled");
    const { attempts } = removal;
    await sleep(500);

    expect(result.status).toBe("failed");
    expect(result.error).toMatch(/compiler directory .*EBUSY/);
    expect(result.error).not.toMatch(/instructions|may still be running/);
    expect(removal.attempts).toBe(attempts);
  });

  it("starts no removal when no time is left, and says so", async () => {
    await expect(releaseLaunch(ownedLaunch("pi", [], marker), undefined, 0)).rejects.toThrow(
      /could not remove the compiler directory/,
    );
    await sleep(50);

    expect(removal.attempts).toBe(0);
    expect(await readdir(area)).toEqual([marker]);
  });

  it("starts no retry at the deadline, even if its timer is late", async () => {
    removal.refusals = Number.POSITIVE_INFINITY;
    const launch = ownedLaunch("pi", [], marker);
    vi.useFakeTimers({ toFake: ["Date"] });
    const released = releaseLaunch(launch, undefined, 5000);
    const outcome = expect(released).rejects.toThrow(/EBUSY/);
    await vi.waitFor(() => expect(removal.attempts).toBe(1));
    vi.setSystemTime(Date.now() + 5000);

    await outcome;

    expect(removal.attempts).toBe(1);
  });

  it("removes the compiler directory of a launcher that cannot be spawned", async () => {
    mocks.spawn.mockImplementation(() => {
      throw new Error("spawn ENAMETOOLONG");
    });

    const result = await runAgent(runOptions({ dir: await makeTempDir(), pi: { command: "pi", args: [] } }));

    expect(result).toMatchObject({ status: "failed", error: "Failed to launch pi: spawn ENAMETOOLONG" });
    expect(await readdir(area)).toEqual([]);
  });

  it("compiles in the run's directory under a lease, and restores the temp variables before it starts the command", () => {
    const script = decodedScript(ownedLaunch("pi", [], marker).args);
    const steps = [
      "$lease = [IO.File]::Open($leaseFile, 'Open', 'Read', 'ReadWrite')",
      "throw 'the compiler directory was retired'",
      "$temp = [Environment]::GetEnvironmentVariable('TEMP')",
      "SetEnvironmentVariable('TEMP', $compilerDir)",
      "SetEnvironmentVariable('TMP', $compilerDir)",
      "$compilerLease = [IO.File]::Open($leaseFile, 'Open', 'Read', 'ReadWrite, Inheritable')",
      "Add-Type",
      "$compilerLease.Dispose()",
      "SetEnvironmentVariable('TEMP', $temp)",
      "SetEnvironmentVariable('TMP', $tmp)",
      "[PiLaunch]::Run(",
    ].map((step) => script.indexOf(step));

    expect(steps).not.toContain(-1);
    expect(steps).toEqual(steps.toSorted((a, b) => a - b));
  });

  it("quotes a directory whose name holds quotes", async () => {
    vi.stubEnv("LOCALAPPDATA", join(await makeTempDir(), "O'Brien\u2019s"));

    expect(compilerDirIn(ownedLaunch("pi", [], marker).args)).toBe(
      join(compilerScratchArea(), marker).replace("O'Brien\u2019s", "O''Brien\u2019\u2019s"),
    );
  });
});
