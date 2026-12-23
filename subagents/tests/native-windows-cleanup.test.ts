import { execFile, type ChildProcess, type SpawnOptions } from "node:child_process";
import { once } from "node:events";
import { watch } from "node:fs";
import { mkdir, readdir, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { runAgent } from "../src/runner.js";
import { decodedScript } from "./support/cleanup-harness.js";
import {
  expectUnconfirmedCleanup,
  hangingAfter,
  ownershipPi,
  refuseTermination,
  startRun,
  type OwnershipPi,
  type OwnershipStep,
} from "./support/ownership.js";
import { agentEnd, assistantEnd, jsonl, sessionHeader, settled } from "./support/pi-events.js";
import { expectGone, isAlive, readPid } from "./support/processes.js";
import { runOptions } from "./support/run-agent.js";
import { makeTempDir } from "./support/temp-dir.js";

const observed = vi.hoisted(() => ({
  started: [] as { name: string; child: ChildProcess }[],
  tempRoot: undefined as string | undefined,
  stopOnlyLauncher: false,
}));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    spawn: (command: string, args: string[], options: SpawnOptions) => {
      const script = decodedScript(args);
      const helper = script.includes("PiLaunch") ? "launcher" : script.includes("PiJob") ? "jobHelper" : undefined;
      const temp = helper && observed.tempRoot && join(observed.tempRoot, helper);
      const env = temp ? { ...(options.env ?? process.env), TEMP: temp, TMP: temp } : options.env;
      const child = actual.spawn(command, args, { ...options, env });
      observed.started.push({ name: helper ?? basename(command), child });
      return child;
    },
  };
});

vi.mock("../src/process-tree.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/process-tree.js")>();
  return {
    ...actual,
    terminateProcessTree: async (...args: Parameters<typeof actual.terminateProcessTree>) => {
      if (!observed.stopOnlyLauncher) return actual.terminateProcessTree(...args);
      args[0].kill("SIGKILL");
      await once(args[0], "exit");
    },
  };
});

afterEach(() => {
  observed.started = [];
  observed.tempRoot = undefined;
  observed.stopOnlyLauncher = false;
  vi.unstubAllEnvs();
});

const describeStarted = () =>
  observed.started.map(({ name, child }) => {
    const state = isAlive(child.pid!) ? "running" : `exit code ${child.exitCode}, signal ${child.signalCode}`;
    return `${name} ${child.pid}: ${state}`;
  });

/** Gives the launcher, the job helper and the runner itself a temp directory each, so a leftover names its source. */
async function separateTempDirs() {
  const root = await makeTempDir();
  const names = ["runner", "launcher", "jobHelper"];
  await Promise.all(names.map((name) => mkdir(join(root, name))));
  const written = new Set<string>();
  const watcher = watch(root, { recursive: true }, (_event, path) => path && written.add(path));
  onTestFinished(() => watcher.close());
  observed.tempRoot = root;
  for (const variable of ["TEMP", "TMP"]) vi.stubEnv(variable, join(root, "runner"));
  return {
    written,
    list: async () =>
      Object.fromEntries(
        await Promise.all(names.map(async (name) => [name, await readdir(join(root, name), { recursive: true })])),
      ) as Record<string, string[]>,
  };
}

/**
 * Lists the processes that name `dir` or that the test or one of `parents` started.
 * Command lines can hold secrets and CI logs are public, so PowerShell compares them and returns only the outcome.
 */
async function listRelatedProcesses(dir: string, parents: number[]): Promise<string[]> {
  const { stdout } = await promisify(execFile)(
    "powershell.exe",
    [
      "-NoProfile",
      "-Command",
      "Get-CimInstance Win32_Process | ForEach-Object { '{0} {1} {2} {3}' -f ([string]$_.CommandLine).Contains($env:RELATED_DIR), $_.ParentProcessId, $_.ProcessId, $_.Name }",
    ],
    { env: { ...process.env, RELATED_DIR: basename(dir) }, timeout: 10_000, killSignal: "SIGKILL" },
  );
  return stdout
    .trim()
    .split(/\r?\n/)
    .map((line) => line.split(" "))
    .filter(([namesDir, parent]) => namesDir === "True" || [process.pid, ...parents].includes(Number(parent)))
    .map(([, parent, pid, ...name]) => `${name.join(" ")} ${pid}, started by ${parent}`);
}

/** Retries the removal for up to 10 seconds and returns each distinct refusal with the processes alive at that time. */
async function removeRecordingRefusals(dir: string, commands: Record<string, number>) {
  const refusals: { error: string; running: string[]; fromMs: number; untilMs: number }[] = [];
  let related: Promise<string[]> | undefined;
  const startedAt = Date.now();
  for (let elapsed = 0; elapsed < 10_000; elapsed = Date.now() - startedAt) {
    try {
      await rm(dir, { recursive: true, force: true });
      break;
    } catch (error) {
      const pids = [
        ...observed.started.map(({ name, child }) => [name, child.pid!] as const),
        ...Object.entries(commands),
      ];
      const running = pids.filter(([, pid]) => isAlive(pid)).map(([name, pid]) => `${name} ${pid}`);
      related ??= listRelatedProcesses(
        dir,
        pids.map(([, pid]) => pid),
      ).catch(({ code, signal }) => [`Listing failed: code ${code}, signal ${signal}`]);
      const last = refusals.at(-1);
      if (last?.error === String(error) && last.running.join() === running.join()) last.untilMs = elapsed;
      else refusals.push({ error: String(error), running, fromMs: elapsed, untilMs: elapsed });
    }
    await sleep(50);
  }
  return { refusals, related: (await related) ?? [] };
}

const completed: OwnershipStep[] = [{ stdout: jsonl(sessionHeader, assistantEnd("done"), agentEnd(), settled()) }];
const incomplete: OwnershipStep[] = [{ stdout: jsonl(assistantEnd("Some findings")) }];

describe.skipIf(process.platform !== "win32")("native Windows cleanup", { timeout: 60_000 }, () => {
  it.each([
    ["completed", completed],
    ["failed", incomplete],
    ["cancelled", hangingAfter()],
  ])("a %s run leaves nothing in the temp directory of the runner, launcher or job helper", async (status, steps) => {
    const standIn = await ownershipPi(steps);
    const temp = await separateTempDirs();

    const result = await (status === "cancelled" ? (await startRun(standIn)).cancel() : runAgent(runOptions(standIn)));
    const left = await temp.list();

    expect(result.status).toBe(status);
    const evidence = ["At return:", ...describeStarted()];
    if (Object.values(left).flat().length > 0) {
      await sleep(3000);
      evidence.push("3 s later:", ...describeStarted(), JSON.stringify(await temp.list()));
      evidence.push("Paths written during the run:", ...temp.written);
    }
    expect(left, evidence.join("\n")).toEqual({ runner: [], launcher: [], jobHelper: [] });
  });

  it.each<[string, (standIn: OwnershipPi) => Promise<void>]>([
    ["the termination tool fails", refuseTermination],
    [
      "cleanup stops only the launcher",
      async () => {
        observed.stopOnlyLauncher = true;
      },
    ],
  ])(
    "the working directory can be removed once the run's commands have exited when %s",
    async (_when, limitCleanup) => {
      const standIn = await ownershipPi(hangingAfter({ holder: { hold: true, ignoreTerm: true } }));
      await limitCleanup(standIn);
      const run = await startRun(standIn);
      const commands = {
        pi: await readPid(join(standIn.dir, "pi.pid")),
        intermediate: await readPid(join(standIn.dir, "intermediate.pid")),
        leaf: await readPid(standIn.leafPidFile),
      };

      expectUnconfirmedCleanup(await run.cancel());
      for (const pid of Object.values(commands).filter(isAlive)) process.kill(pid, "SIGKILL");
      await Promise.all(Object.values(commands).map(expectGone));

      const { refusals, related } = await removeRecordingRefusals(standIn.dir, commands);
      expect(refusals, ["Related processes at the first refusal:", ...related].join("\n")).toEqual([]);
    },
  );
});
