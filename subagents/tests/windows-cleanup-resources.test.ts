import type { ChildProcess } from "node:child_process";
import { mkdir, readdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ownedLaunch } from "../src/process-ownership.js";
import { createWindowsHost, decodedScript, marker, type WindowsHost } from "./support/cleanup-harness.js";
import { agentEnd, assistantEnd, jsonl, sessionHeader, settled } from "./support/pi-events.js";
import { makeTempDir, writeFileIn } from "./support/temp-dir.js";

const mocks = vi.hoisted(() => ({ execFile: vi.fn(), spawn: vi.fn() }));
const removal = vi.hoisted(() => ({ refusals: 0, attempts: 0 }));

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  ...mocks,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    rm: async (path: string, options: object) => {
      if (basename(path).startsWith("pi-compiler-") && ++removal.attempts <= removal.refusals)
        throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
      return actual.rm(path, options);
    },
  };
});

const compilerDirIn = (args: string[]) => /\$compilerDir = '(.+)'/.exec(decodedScript(args))?.[1];

describe("resources of the simulated Windows launcher and job helper", { timeout: 15_000 }, () => {
  let host: WindowsHost;
  let tmp: string;

  beforeEach(async () => {
    tmp = await makeTempDir();
    for (const variable of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(variable, tmp);
    Object.assign(removal, { refusals: 0, attempts: 0 });
    host = createWindowsHost(mocks);
  });

  afterEach(() => {
    host.restore();
    vi.unstubAllEnvs();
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
          launcher.child.stdout.write(jsonl(sessionHeader, assistantEnd("The answer"), agentEnd(), settled()));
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

  it("keeps a complete reply when the job helper never exits", async () => {
    expect(await startRun("nothing").finish("completed")).toMatchObject({ status: "completed", output: "The answer" });
  });

  it.each(["completed", "cancelled"])(
    "removes the one compiler directory of a %s run, although it is busy at first, and nothing else",
    async (outcome) => {
      const run = startRun("end");
      const [launcherDir, helperDir] = run.compilerDirs;
      expect(helperDir).toBe(launcherDir);
      expect(dirname(launcherDir!)).toBe(tmp);
      await writeFileIn(launcherDir!, "abc/abc.dll", "");
      await mkdir(join(tmp, "pi-compiler-other"));
      removal.refusals = 1;

      expect(await run.finish(outcome)).toMatchObject({ status: outcome });
      expect(await readdir(tmp)).toEqual(["pi-compiler-other"]);
    },
  );

  it("reports a compiler directory it cannot remove, but not as instructions, and stops trying once it returns", async () => {
    const run = startRun("end");
    await mkdir(run.compilerDirs[0]!);
    removal.refusals = Number.POSITIVE_INFINITY;

    const result = await run.finish("cancelled");
    const { attempts } = removal;
    await sleep(500);

    expect(result.status).toBe("failed");
    expect(result.error).toMatch(/compiler directory .*EBUSY/);
    expect(result.error).not.toMatch(/instructions|may still be running/);
    expect(removal.attempts).toBe(attempts);
  });

  it("compiles in the run's directory and restores the temp variables before it starts the command", () => {
    const script = decodedScript(ownedLaunch("pi", [], marker).args);
    const steps = [
      "$temp = [Environment]::GetEnvironmentVariable('TEMP')",
      "SetEnvironmentVariable('TEMP', $compilerDir)",
      "SetEnvironmentVariable('TMP', $compilerDir)",
      "Add-Type",
      "SetEnvironmentVariable('TEMP', $temp)",
      "SetEnvironmentVariable('TMP', $tmp)",
      "[PiLaunch]::Run(",
    ].map((step) => script.indexOf(step));

    expect(steps).not.toContain(-1);
    expect(steps).toEqual(steps.toSorted((a, b) => a - b));
  });

  it("quotes a temp directory whose name holds quotes", () => {
    for (const variable of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(variable, join(tmp, "O'Brien\u2019s"));

    expect(compilerDirIn(ownedLaunch("pi", [], marker).args)).toBe(
      join(tmp, "O''Brien\u2019\u2019s", `pi-compiler-${marker}`),
    );
  });
});
