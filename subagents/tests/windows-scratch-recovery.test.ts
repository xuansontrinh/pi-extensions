import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, realpath, rm, symlink, utimes } from "node:fs/promises";
import { basename, join, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { compilerScratchArea, reclaimCompilerScratch } from "../src/windows-scratch.js";
import { checkAndRetireScratch, listScratchEntries, removeRetiredScratch } from "../src/windows-scratch-steps.js";
import { isolateTempDir } from "./support/isolated-run.js";
import { agentEnd, assistantEnd, jsonl, sessionHeader, settled } from "./support/pi-events.js";
import { onPlatform } from "./support/platform.js";
import { expectGone, isAlive, killRecordedProcessesOnFinish, readPid } from "./support/processes.js";
import { standInPi, type Step } from "./support/stand-in-pi.js";
import { makeTempDir, writeFileIn } from "./support/temp-dir.js";

vi.mock("../src/windows-scratch-steps.js", { spy: true });

const session = fileURLToPath(new URL("./fixtures/scratch-session.mjs", import.meta.url));
const LONG_AGO = new Date("2020-01-01");
const stall = () => new Promise<never>(() => {});

/**
 * Windows still refuses to remove the files and the working directory of a killed process for a moment after its pid is
 * gone. A directory that stays in use fails the test.
 */
const removeOnceReleasedOnFinish = (dir: string) =>
  onTestFinished(() => rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }), 30_000);

/** Points the user's directories at fresh ones, so no test can reach the scratch area of the person running it. */
async function isolateArea(): Promise<string> {
  const local = await realpath(await makeTempDir());
  vi.stubEnv("LOCALAPPDATA", local);
  await isolateTempDir();
  const area = compilerScratchArea();
  if (!area.startsWith(local + sep)) throw new Error(`The scratch area ${area} is not in LOCALAPPDATA.`);
  removeOnceReleasedOnFinish(area);
  return area;
}

const directoriesIn = async (area: string) =>
  (await readdir(area, { withFileTypes: true })).filter((entry) => entry.isDirectory()).map(({ name }) => name);

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllEnvs();
});

describe("compiler scratch recovery on a simulated Windows", { timeout: 30_000 }, () => {
  let area: string;

  beforeEach(async () => {
    onPlatform("win32");
    area = await isolateArea();
  });

  async function unknownScratch(name: string) {
    const file = await writeFileIn(area, `${name}/abc/abc.dll`, "unknown");
    await utimes(join(area, name), LONG_AGO, LONG_AGO);
    return file;
  }

  it("reports nothing when no run has created the area", async () => {
    expect(await reclaimCompilerScratch()).toEqual({ unverified: 0 });
  });

  it("ignores old compiler directories, private instructions and other data in the temp directory", async () => {
    const files = await Promise.all(
      ["pi-compiler-0b7c/abc/abc.dll", "pi-subagent-x1/instructions.md", "other/data.txt"].map((path) =>
        writeFileIn(process.env.TEMP!, path, "keep"),
      ),
    );

    expect(await reclaimCompilerScratch()).toEqual({ unverified: 0 });
    expect(files.filter((file) => !existsSync(file))).toEqual([]);
  });

  it("keeps and counts directories without proof of ownership, however old", async () => {
    const files = [await unknownScratch("first"), await unknownScratch("second")];

    expect(await reclaimCompilerScratch()).toEqual({ unverified: 2 });
    expect(files.filter((file) => !existsSync(file))).toEqual([]);
  });

  it("counts a link in the area without following it", async () => {
    const outside = await makeTempDir();
    const file = await writeFileIn(outside, "abc/abc.dll", "keep");
    await mkdir(area, { recursive: true });
    await symlink(outside, join(area, "linked"), "junction");

    expect(await reclaimCompilerScratch()).toEqual({ unverified: 1 });
    expect(await readFile(file, "utf8")).toBe("keep");
  });

  it("neither counts nor removes a file in the area", async () => {
    const file = await writeFileIn(area, "notes.txt", "keep");

    expect(await reclaimCompilerScratch()).toEqual({ unverified: 0 });
    expect(await readFile(file, "utf8")).toBe("keep");
  });

  it("does not follow an area that is itself a link", async () => {
    const outside = await makeTempDir();
    const file = await writeFileIn(outside, "run/abc/abc.dll", "keep");
    await mkdir(join(area, ".."), { recursive: true });
    await symlink(outside, area, "junction");

    await reclaimCompilerScratch();

    expect(await readFile(file, "utf8")).toBe("keep");
  });

  /** The steps are substituted for these, so what the directories hold does not matter. */
  const addCandidates = (names: string[]) =>
    Promise.all(names.map((name) => mkdir(join(area, name), { recursive: true })));

  it("removes only what the check retired and counts only what it could not verify", async () => {
    const answers = {
      live: { state: "active" },
      unknown: { state: "unverified" },
      abandoned: { state: "retired", directory: join(area, "abandoned.retired") },
    } as const;
    await addCandidates(Object.keys(answers));
    vi.mocked(checkAndRetireScratch).mockImplementation(
      async (directory: string) => answers[basename(directory) as keyof typeof answers],
    );
    vi.mocked(removeRetiredScratch).mockResolvedValue(undefined);

    expect(await reclaimCompilerScratch()).toEqual({ unverified: 1 });
    expect(vi.mocked(removeRetiredScratch).mock.calls.map(([directory]) => directory)).toEqual([
      answers.abandoned.directory,
    ]);
  });

  const troubles = { stalls: stall, fails: () => Promise.reject(new Error("EBUSY: resource busy or locked")) };

  it.each([
    { step: "check", trouble: "stalls" },
    { step: "check", trouble: "fails" },
    { step: "removal", trouble: "stalls" },
    { step: "removal", trouble: "fails" },
  ] as const)("counts one candidate whose $step $trouble and removes the others", async ({ step, trouble }) => {
    const names = ["first", "second", "third"];
    await addCandidates(names);
    // The first one reached, since only that shows that recovery goes on to the others.
    let troubled: string | undefined;
    const isTroubled = (name: string) => (troubled ??= name) === name;
    const removed: string[] = [];
    vi.mocked(checkAndRetireScratch).mockImplementation(async (directory: string) => {
      if (step === "check" && isTroubled(basename(directory))) return troubles[trouble]();
      return { state: "retired", directory: `${directory}.retired` };
    });
    vi.mocked(removeRetiredScratch).mockImplementation(async (directory: string) => {
      const name = basename(directory, ".retired");
      if (step === "removal" && isTroubled(name)) return troubles[trouble]();
      removed.push(name);
    });
    const startedAt = Date.now();

    expect(await reclaimCompilerScratch()).toEqual({ unverified: 1 });
    expect(Date.now() - startedAt).toBeLessThan(5000);
    expect([troubled, ...removed].toSorted()).toEqual(names);
  });

  it("returns within its total time when every check stalls, and starts nothing when they answer later", async () => {
    const names = ["first", "second", "third", "fourth", "fifth"];
    await addCandidates(names);
    const signals: AbortSignal[] = [];
    const answerLate: (() => void)[] = [];
    vi.mocked(checkAndRetireScratch).mockImplementation((directory: string, signal: AbortSignal) => {
      signals.push(signal);
      return new Promise((resolve) => answerLate.push(() => resolve({ state: "retired", directory })));
    });
    vi.mocked(removeRetiredScratch).mockResolvedValue(undefined);
    const startedAt = Date.now();

    const { unverified } = await reclaimCompilerScratch();

    expect(Date.now() - startedAt).toBeLessThan(10_000);
    const checks = signals.length;
    expect(checks).toBeGreaterThan(0);
    expect(signals.filter((signal) => !signal.aborted)).toEqual([]);
    expect(unverified).toBeGreaterThanOrEqual(checks);
    expect(unverified).toBeLessThanOrEqual(names.length);

    answerLate.forEach((answer) => answer());
    await sleep(200);

    expect(checkAndRetireScratch).toHaveBeenCalledTimes(checks);
    expect(removeRetiredScratch).not.toHaveBeenCalled();
  });

  it("handles entries while the listing goes on, and starts nothing for one listed after its total time", async () => {
    await addCandidates(["unknown", "abandoned", "late"]);
    let resume!: () => void;
    const resumed = new Promise<void>((resolve) => (resume = resolve));
    const listed: string[] = [];
    const list = (name: string) => {
      listed.push(name);
      return { path: join(area, name), kind: "directory" } as const;
    };
    vi.mocked(listScratchEntries).mockImplementation(async function* () {
      yield list("unknown");
      // Long enough that a time limit which starts again with each entry would exceed the total.
      await sleep(5000);
      yield list("abandoned");
      await resumed;
      yield list("late");
    });
    vi.mocked(checkAndRetireScratch).mockImplementation(async (directory: string) =>
      basename(directory) === "unknown"
        ? { state: "unverified" }
        : { state: "retired", directory: `${directory}.retired` },
    );
    vi.mocked(removeRetiredScratch).mockResolvedValue(undefined);
    const startedAt = Date.now();

    expect(await reclaimCompilerScratch()).toEqual({ unverified: 1 });

    expect(Date.now() - startedAt).toBeLessThan(10_000);
    expect(listed).toEqual(["unknown", "abandoned"]);
    expect(listScratchEntries).toHaveBeenCalledTimes(1);
    const [root, signal] = vi.mocked(listScratchEntries).mock.calls[0]!;
    expect(root).toBe(area);
    expect(signal.aborted).toBe(true);

    resume();
    await vi.waitFor(() => expect(listed).toContain("late"));
    await sleep(200);

    expect(vi.mocked(checkAndRetireScratch).mock.calls.map(([directory]) => basename(directory))).toEqual([
      "unknown",
      "abandoned",
    ]);
    expect(vi.mocked(removeRetiredScratch).mock.calls.map(([directory]) => basename(directory))).toEqual([
      "abandoned.retired",
    ]);
  });
});

describe.skipIf(process.platform !== "win32")("native Windows compiler scratch recovery", { timeout: 120_000 }, () => {
  const patient = { timeout: 45_000, interval: 250 };
  const hanging: Step[] = [{ ready: true }, { hang: true }];
  const answering: Step[] = [{ stdout: jsonl(sessionHeader, assistantEnd("The answer"), agentEnd(), settled()) }];

  /**
   * Windows ends the children of a Node process with it, unless they are detached. A detached process has no console,
   * which PowerShell may need, so what gets detached is a Node process that starts the launcher.
   */
  const relay = `
const { spawn } = require("node:child_process");
const { writeFileSync } = require("node:fs");
const [command, ...args] = process.argv.slice(1);
writeFileSync("relay.pid", String(process.pid));
const launcher = spawn(command, args, { stdio: "inherit", windowsHide: true });
writeFileSync("launcher.pid", String(launcher.pid));`;
  // The launcher is the first process that a run spawns.
  const relayLauncher = `
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
const { spawn } = childProcess;
childProcess.spawn = (command, args, options) => {
  childProcess.spawn = spawn;
  syncBuiltinESMExports();
  const relayed = ["-e", ${JSON.stringify(relay)}, "--", command, ...args];
  return spawn(process.execPath, relayed, { ...options, detached: true });
};
syncBuiltinESMExports();`;
  const launcherOutlivesParent = ["--import", `data:text/javascript,${encodeURIComponent(relayLauncher)}`];

  /** Delegates from a parent process of its own, which can be killed without any of its cleanup. */
  async function startParent(steps: Step[], nodeOptions: string[] = []) {
    const { dir, pi, readyFile } = await standInPi(steps);
    // These run in reverse, after the parent is killed: every process that works in the directory ends before its removal.
    removeOnceReleasedOnFinish(dir);
    killRecordedProcessesOnFinish(dir, ["relay.pid", "launcher.pid", "pi.pid"]);
    const parent = spawn(process.execPath, [...nodeOptions, session, "run", dir, JSON.stringify(pi)], {
      stdio: "ignore",
    });
    const exited = once(parent, "exit");
    async function kill() {
      parent.kill("SIGKILL");
      if (parent.exitCode === null && parent.signalCode === null) await exited;
    }
    onTestFinished(kill);
    const piPid = () => readPid(join(dir, "pi.pid"));
    return {
      kill,
      piPid,
      piReady: () => vi.waitFor(() => expect(existsSync(readyFile)).toBe(true), patient),
      async killPi() {
        const pid = await piPid();
        let refusal: unknown;
        try {
          process.kill(pid, "SIGKILL");
        } catch (error) {
          // Windows may have ended it with its parent, or be doing so. Reported below unless it is gone.
          refusal = error;
        }
        await vi.waitFor(
          () =>
            expect(() => process.kill(pid, 0), `Pi is still there. Killing it: ${refusal ?? "accepted"}`).toThrow(
              expect.objectContaining({ code: "ESRCH" }),
            ),
          patient,
        );
      },
      result: async () => {
        await exited;
        return JSON.parse(await readFile(join(dir, "result.json"), "utf8")) as unknown;
      },
    };
  }

  /** Returns the directories left by a run whose parent and Pi were both killed. */
  async function abandonRun(area: string) {
    const before = existsSync(area) ? await directoriesIn(area) : [];
    const parent = await startParent(hanging);
    await parent.piReady();
    await parent.kill();
    await parent.killPi();
    const left = (await directoriesIn(area)).filter((name) => !before.includes(name));
    expect(left).not.toEqual([]);
    return left;
  }

  /** Windows takes a moment to end the launcher and the job helper of a killed parent, and their runs stay live until then. */
  const recoverUntil = (check: (result: { unverified: number }) => Promise<void>) =>
    vi.waitFor(async () => check(await reclaimCompilerScratch()), patient);

  const recoverEverything = (area: string) =>
    recoverUntil(async (result) => {
      expect(await directoriesIn(area)).toEqual([]);
      expect(result).toEqual({ unverified: 0 });
    });

  const recoverAllButOne = (area: string) =>
    recoverUntil(async (result) => {
      expect(await directoriesIn(area)).toHaveLength(1);
      expect(result).toEqual({ unverified: 1 });
    });

  it("removes what a run left when its parent was killed", async () => {
    const area = await isolateArea();
    await abandonRun(area);

    await recoverEverything(area);
  });

  it("keeps the scratch of a Pi that outlives its killed parent, however old, and does not report it", async () => {
    const area = await isolateArea();
    const parent = await startParent(hanging, launcherOutlivesParent);
    await parent.piReady();
    const pi = await parent.piPid();
    await parent.kill();
    const live = await directoriesIn(area);
    expect(live).not.toEqual([]);
    for (const name of live) await utimes(join(area, name), LONG_AGO, LONG_AGO);
    expect(isAlive(pi)).toBe(true);

    expect(await reclaimCompilerScratch()).toEqual({ unverified: 0 });
    expect(await directoriesIn(area)).toEqual(live);
    expect(isAlive(pi)).toBe(true);
  });

  it("removes an abandoned run while another Pi session is active and keeps the active one", async () => {
    const area = await isolateArea();
    const abandoned = await abandonRun(area);
    const active = await startParent(hanging);
    await active.piReady();
    const live = (await directoriesIn(area)).filter((name) => !abandoned.includes(name));
    expect(live).not.toEqual([]);

    await recoverUntil(async (result) => {
      expect(await directoriesIn(area)).toEqual(live);
      expect(result).toEqual({ unverified: 0 });
    });
  });

  it("does not disturb a run of another session that starts and finishes during repeated recovery", async () => {
    await isolateArea();
    const parent = await startParent(answering);
    let finished = false;
    const result = parent.result().finally(() => (finished = true));

    while (!finished) await reclaimCompilerScratch();

    expect(await result).toMatchObject({ status: "completed", output: "The answer" });
  });

  it("finishes a recovery that was killed after it retired a run and before it removed it", async () => {
    const area = await isolateArea();
    await abandonRun(area);
    const retiredFile = join(await makeTempDir(), "retired.txt");
    const interrupted = spawn(process.execPath, [session, "recover-until-first-removal", retiredFile], {
      stdio: ["ignore", "ignore", "inherit"],
    });
    onTestFinished(() => void interrupted.kill());
    await once(interrupted, "exit");
    expect(existsSync(await readFile(retiredFile, "utf8"))).toBe(true);

    await recoverEverything(area);
  });

  it("counts an abandoned run whose check stalls, still removes the next one, and removes the first once it answers", async () => {
    const area = await isolateArea();
    const [stalled] = await abandonRun(area);
    await abandonRun(area);
    const actual = await vi.importActual<typeof import("../src/windows-scratch-steps.js")>(
      "../src/windows-scratch-steps.js",
    );
    vi.mocked(checkAndRetireScratch).mockImplementation((directory: string, signal: AbortSignal) =>
      basename(directory) === stalled ? stall() : actual.checkAndRetireScratch(directory, signal),
    );

    await recoverAllButOne(area);

    vi.mocked(checkAndRetireScratch).mockReset();
    await recoverEverything(area);
  });

  it("counts a run it cannot remove, still removes the next one, and removes the first once it can", async () => {
    const area = await isolateArea();
    const [held] = await abandonRun(area);
    // Windows refuses to remove or rename the working directory of a running process.
    const holder = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      cwd: join(area, held!),
      stdio: "ignore",
    });
    onTestFinished(async () => {
      holder.kill();
      await expectGone(holder.pid!);
    });
    await abandonRun(area);

    await recoverAllButOne(area);

    holder.kill();
    await expectGone(holder.pid!);
    await recoverEverything(area);
  });

  it("does not follow a link inside an abandoned run", async () => {
    const area = await isolateArea();
    const outside = await makeTempDir();
    const file = await writeFileIn(outside, "data.txt", "keep");
    const [linked] = await abandonRun(area);
    await symlink(outside, join(area, linked!, "linked"), "junction");
    await abandonRun(area);

    await recoverUntil(async () => expect((await directoriesIn(area)).length).toBeLessThan(2));

    expect(await readFile(file, "utf8")).toBe("keep");
  });

  it("removes an abandoned run when two recoveries overlap", async () => {
    const area = await isolateArea();
    await abandonRun(area);

    await vi.waitFor(async () => {
      await Promise.all([reclaimCompilerScratch(), reclaimCompilerScratch()]);
      expect(await directoriesIn(area)).toEqual([]);
    }, patient);
  });
});
