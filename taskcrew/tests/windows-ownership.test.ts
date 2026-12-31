import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { win32 } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHistoryStore, type HistoryStore } from "../src/history.js";
import { ownedLaunch, trackOwnership } from "../src/process-ownership.js";
import { terminateProcessTree } from "../src/process-tree.js";
import { runAgent } from "../src/runner.js";
import { decodedScript as decoded } from "./support/cleanup-harness.js";
import { fakeHistorySession } from "./support/run-agent.js";
import { makeTempDir } from "./support/temp-dir.js";

const mocks = vi.hoisted(() => ({ execFile: vi.fn(), spawn: vi.fn() }));

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  ...mocks,
}));

type Entry = [pid: number, ppid: number, started: number];

const marker = "run";
const realPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
let listing: Entry[] = [];
let taskkilled: string[][] = [];
let afterListing: () => void = () => {};
let jobMembers: number[] = [];
let helperLines: string[] = [];
let answerOnlyAfterTaskkill = false;
let onJobTermination: () => void = () => {};
let helpers: { killed: boolean; kills: number; ended: boolean; emitter: EventEmitter }[] = [];
let refuseHelperKill = false;
let memberQueries = 0;
let jobTerminations = 0;
let terminateRequests = 0;
/** The diagnostic with which a ready helper refuses every members or terminate request. */
let membersError: string | undefined;
let terminateError: string | undefined;
/** A helper that reads its requests and never answers one. */
let silentHelper = false;
/** Members that outlive the job's termination. */
let survivors: number[] = [];

const list = (...entries: Entry[]) => {
  listing = entries;
};

const isPowerShell = (command: string) => command.endsWith("powershell.exe");

function fakeChild(pid: number): ChildProcess {
  return Object.assign(new EventEmitter(), { pid, exitCode: null, signalCode: null, kill: vi.fn() }) as never;
}

// Stands in for the PowerShell helper that holds the job: it answers a handshake, then one line per request, `pids ...`
// for `members` and `terminated` for `terminate`, which ends every member but the `survivors`. A real helper whose
// launcher has not created the job answers only once the launcher has been killed.
function fakeHelper() {
  const stdout = new PassThrough();
  const emitter = new EventEmitter();
  const state = { killed: false, kills: 0, ended: false, emitter };
  helpers.push(state);
  setImmediate(() => helperLines.forEach((line) => stdout.write(`${line}\n`)));
  return Object.assign(emitter, {
    stdout,
    stdin: Object.assign(new EventEmitter(), {
      write: (line: string) => {
        const terminate = line.trim() === "terminate";
        if (terminate) terminateRequests++;
        else memberQueries++;
        if (silentHelper) return;
        const answer = () => {
          const failure = terminate ? terminateError : membersError;
          if (failure !== undefined) stdout.write(`error ${failure}\n`);
          else if (answerOnlyAfterTaskkill && taskkilled.length === 0) setTimeout(answer, 5);
          else if (terminate) {
            jobTerminations++;
            const ended = jobMembers.filter((member) => !survivors.includes(member));
            jobMembers = jobMembers.filter((member) => !ended.includes(member));
            listing = listing.filter(([listed]) => !ended.includes(listed));
            onJobTermination();
            stdout.write("terminated\n");
          } else stdout.write(`pids ${jobMembers.join(" ")}\n`);
        };
        setImmediate(answer);
      },
      end: () => {
        state.ended = true;
      },
    }),
    // Node reports a refused signal as an error event, emitted before `kill` returns.
    kill: () => {
      state.killed = true;
      state.kills++;
      if (refuseHelperKill) emitter.emit("error", Object.assign(new Error("kill EPERM"), { code: "EPERM" }));
    },
  });
}

type Taskkill = { code: number; removes: boolean };
const stops: Taskkill = { code: 0, removes: true };
// Unless a test says otherwise, taskkill succeeds and removes the process itself from the listing and the job.
let taskkillOutcome: (pid: number, attempt: number) => Taskkill = () => stops;

const spawnTool = (command: string, args: string[]) => {
  if (isPowerShell(command)) return fakeHelper();
  taskkilled.push(args);
  const pid = Number(args[1]);
  const { code, removes } = taskkillOutcome(pid, taskkilled.filter(([, target]) => target === args[1]).length);
  if (removes) {
    listing = listing.filter(([listed]) => listed !== pid);
    jobMembers = jobMembers.filter((member) => member !== pid);
  }
  const killer = new EventEmitter();
  setImmediate(() => killer.emit("close", code));
  return killer;
};

const exit = (child: ChildProcess, code = 0) => {
  Object.assign(child, { exitCode: code });
  child.emit("exit", code, null);
};

/** Makes the launcher exit shortly after the tool that stops it is started. */
const exitWhenLauncherIsKilled = (child: ChildProcess) => {
  mocks.spawn.mockImplementation((command: string, args: string[]) => {
    const tool = spawnTool(command, args);
    if (!isPowerShell(command)) setImmediate(() => exit(child));
    return tool;
  });
};

/** A tool factory whose taskkill never finishes, while the launcher exits as soon as taskkill starts. */
const stalledTaskkill = (exitLauncher: () => void) => (command: string) => {
  if (isPowerShell(command)) return fakeHelper();
  setImmediate(exitLauncher);
  return new EventEmitter();
};

beforeEach(() => {
  Object.defineProperty(process, "platform", { value: "win32" });
  listing = [];
  taskkilled = [];
  afterListing = () => {};
  jobMembers = [];
  helperLines = ["ready"];
  answerOnlyAfterTaskkill = false;
  onJobTermination = () => {};
  helpers = [];
  refuseHelperKill = false;
  memberQueries = 0;
  jobTerminations = 0;
  terminateRequests = 0;
  silentHelper = false;
  membersError = undefined;
  terminateError = undefined;
  survivors = [];
  taskkillOutcome = () => stops;
  vi.spyOn(process, "kill").mockReturnValue(true);
  mocks.execFile.mockImplementation((_file, _args, _options, callback) => {
    callback(null, { stdout: listing.map((entry) => entry.join(" ")).join("\r\n") });
    afterListing();
  });
  mocks.spawn.mockImplementation(spawnTool);
});

afterEach(() => {
  vi.useRealTimers();
  Object.defineProperty(process, "platform", realPlatform);
  vi.mocked(process.kill).mockRestore();
  vi.clearAllMocks();
});

const targets = () => taskkilled.map((args) => args[1]);

describe("Windows process ownership", () => {
  it("drops a recorded process whose pid was reused, even when the start moved by less than two seconds", async () => {
    list([200, 1, 9_000_000], [201, 200, 9_000_100]);
    const owned = trackOwnership(fakeChild(200), marker);
    await vi.waitFor(() => expect(owned.recorded).toEqual([200, 201]));

    list([1, 0, 1], [200, 1, 9_000_000], [201, 999, 9_001_900], [999, 1, 8_000_000]);

    expect(await owned.refresh()).toEqual([200]);
    expect(owned.recorded).toEqual([200]);
    owned.stop();
  });

  it("does not claim a process that was created before its parent", async () => {
    list([200, 1, 9_000_000], [300, 200, 8_990_000], [301, 200, 9_000_500]);
    const owned = trackOwnership(fakeChild(200), marker);

    expect(await owned.refresh()).toEqual([200, 301]);
    owned.stop();
  });

  it("does not claim a process that points at a recorded parent which has since exited", async () => {
    list([200, 1, 9_000_000], [250, 200, 9_000_100]);
    const owned = trackOwnership(fakeChild(200), marker);
    jobMembers = [200, 250];
    await vi.waitFor(() => expect(owned.recorded).toEqual([200, 250]));

    list([200, 1, 9_000_000], [510, 250, 9_000_200]);
    jobMembers = [200];

    expect(await owned.refresh()).toEqual([200]);
    owned.stop();
  });

  it("claims a job member whose parent exited before any listing saw it", async () => {
    list([1, 0, 1], [200, 1, 9_000_000]);
    const owned = trackOwnership(fakeChild(200), marker);
    await vi.waitFor(() => expect(owned.recorded).toEqual([200]));

    list([1, 0, 1], [200, 1, 9_000_000], [370, 999, 9_000_300], [371, 370, 9_000_400]);
    jobMembers = [200, 370];

    expect(await owned.refresh()).toEqual([200, 370, 371]);
    expect(owned.failure).toBeUndefined();
    owned.stop();
  });

  it("leaves unclaimed an orphan born during the run whose parent no listing saw, when it is not in the job", async () => {
    list([1, 0, 1], [200, 1, 9_000_000]);
    const owned = trackOwnership(fakeChild(200), marker);
    await vi.waitFor(() => expect(owned.recorded).toEqual([200]));

    list([1, 0, 1], [200, 1, 9_000_000], [510, 999, 9_000_300], [511, 510, 9_000_400]);
    jobMembers = [200];

    expect(await owned.refresh()).toEqual([200]);
    owned.stop();
  });

  it("claims a job member that the listing, made just before, does not hold yet", async () => {
    list([1, 0, 1], [200, 1, 9_000_000]);
    const owned = trackOwnership(fakeChild(200), marker);
    jobMembers = [200, 370];

    expect(await owned.refresh()).toEqual([200, 370]);
    expect(owned.recorded).toEqual([200, 370]);
    owned.stop();
  });

  it("releases the job helper when tracking stops", async () => {
    list([200, 1, 9_000_000]);
    const owned = trackOwnership(fakeChild(200), marker);
    await owned.refresh();

    owned.stop();

    expect(helpers.map(({ killed, ended }) => ({ killed, ended }))).toEqual([{ killed: false, ended: true }]);
  });

  it("stops a job helper that is still waiting for the job instead of leaving it to time out", () => {
    helperLines = [];
    const owned = trackOwnership(fakeChild(200), marker);

    owned.stop();

    expect(helpers.map(({ killed, ended }) => ({ killed, ended }))).toEqual([{ killed: true, ended: true }]);
  });

  it("starts no job helper without a run marker, since no launcher created a job", () => {
    trackOwnership(fakeChild(200)).stop();

    expect(helpers).toEqual([]);
  });

  it("starts no job helper for a child that already exited", async () => {
    const child = fakeChild(200);
    exit(child);
    const owned = trackOwnership(child, marker);

    expect(await owned.refresh()).toEqual([]);
    expect(helpers).toEqual([]);
    owned.stop();
  });

  it("reports an unavailable job and still tracks the processes the listing ties to the child", async () => {
    helperLines = ["error CreateJobObject failed with error 5"];
    list([1, 0, 1], [200, 1, 9_000_000], [201, 200, 9_000_100], [370, 999, 9_000_300]);
    const owned = trackOwnership(fakeChild(200), marker);

    expect(await owned.refresh()).toEqual([200, 201]);
    expect(owned.failure?.message).toBe(
      "Windows job object initialization failed: CreateJobObject failed with error 5",
    );
    expect(helpers[0]?.killed).toBe(true);
    owned.stop();
  });

  it("reports a refused membership inspection as such, with the helper's diagnostic", async () => {
    membersError = "QueryInformationJobObject failed with error 5";
    list([1, 0, 1], [200, 1, 9_000_000], [201, 200, 9_000_100]);
    const owned = trackOwnership(fakeChild(200), marker);

    expect(await owned.refresh()).toEqual([200, 201]);
    expect(owned.failure?.message).toBe(
      "Windows job object membership inspection failed: QueryInformationJobObject failed with error 5",
    );
    owned.stop();
  });

  it("reports a job helper that exits without answering", async () => {
    helperLines = [];
    list([200, 1, 9_000_000]);
    const owned = trackOwnership(fakeChild(200), marker);
    const refreshed = owned.refresh();
    await vi.waitFor(() => expect(helpers).toHaveLength(1));
    helpers[0]?.emitter.emit("exit", 1);

    expect(await refreshed).toEqual([200]);
    expect(owned.failure?.message).toMatch(/job helper exited/);
    owned.stop();
  });

  it("still asks the job for its members when the process listing fails", async () => {
    list([1, 0, 1], [200, 1, 9_000_000], [201, 200, 9_000_100]);
    jobMembers = [200, 201];
    const owned = trackOwnership(fakeChild(200), marker);
    await vi.waitFor(() => expect(owned.recorded).toEqual([200, 201]));
    mocks.execFile.mockImplementation((_file, _args, _options, callback) => callback(new Error("listing unavailable")));

    expect(await owned.refresh()).toEqual([200, 201]);
    expect(owned.failure?.message).toMatch(/listing unavailable/);
    owned.stop();
  });

  describe("with an unresponsive job helper", () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      helperLines = [];
      list([200, 1, 9_000_000]);
    });

    it("gives it only the request time once cleanup begins, however long its startup may last", async () => {
      const owned = trackOwnership(fakeChild(200), marker);
      await vi.advanceTimersByTimeAsync(1000);
      const refreshed = owned.refresh();
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(5000);

      expect(await refreshed).toEqual([200]);
      expect(owned.failure?.message).toMatch(/did not answer/);
      owned.stop();
    });

    it("settles the pending requests and clears their timers when tracking stops", async () => {
      const owned = trackOwnership(fakeChild(200), marker);
      const refreshed = owned.refresh();
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBeGreaterThan(0);

      owned.stop();
      await refreshed;

      expect(vi.getTimerCount()).toBe(0);
    });

    it("does not loop when the system refuses to stop the helper", () => {
      refuseHelperKill = true;
      const owned = trackOwnership(fakeChild(200), marker);

      expect(() => owned.stop()).not.toThrow();
      expect(helpers[0]?.kills).toBeLessThan(5);
    });
  });
});

describe("Windows launch", () => {
  const launched = (command: string, args: string[]) => ownedLaunch(command, args, marker);

  it("reserves launcher stderr and acknowledges managed commands only after a successful resume", () => {
    const script = decoded(ownedLaunch("bash", [], marker, "", true).args);
    expect(script).toContain('startup.error = ready == "" ? GetStdHandle(-12) : startup.output;');
    expect(script).toMatch(
      /Check\(ResumeThread\(started.thread\) == 1, "ResumeThread"\);\s+Console.Error.WriteLine\(ready\);/,
    );
    expect(script).toContain("TerminateProcess(started.process, 1)");
  });

  it("joins the job before it starts the command, so no descendant can start outside it", () => {
    const script = decoded(launched("pi", []).args);

    expect(script.indexOf("CreateJobObject(IntPtr.Zero, jobName)")).toBeGreaterThan(-1);
    expect(script.indexOf("AssignProcessToJobObject(job, GetCurrentProcess())")).toBeGreaterThan(
      script.indexOf("CreateJobObject(IntPtr.Zero, jobName)"),
    );
    expect(script.indexOf("CreateProcess(null")).toBeGreaterThan(script.indexOf("AssignProcessToJobObject(job, Get"));
  });

  it("names the job after the run, and watches the job of that name", async () => {
    list([200, 1, 9_000_000]);
    const owned = trackOwnership(fakeChild(200), marker);
    await owned.refresh();
    owned.stop();

    const helperArgs = mocks.spawn.mock.calls.find(([command]) => isPowerShell(command))?.[1] as string[];
    const jobName = "Local\\pi-subagents-run";
    expect(decoded(launched("pi", []).args)).toContain(`PiLaunch]::Run('${jobName}'`);
    expect(decoded(helperArgs)).toContain(`PiJob]::Open('${jobName}'`);
  });

  it("hands the command line over through the environment, not the launcher's own arguments", () => {
    const { command, args, env } = launched("C:\\Program Files\\nodejs\\node.exe", ["plain", "two words", ""]);

    expect(win32.isAbsolute(command)).toBe(true);
    expect(command).toMatch(/\\WindowsPowerShell\\v1\.0\\powershell\.exe$/);
    expect(args.join(" ")).not.toContain("two words");
    expect(env["PI_SUBAGENTS_COMMAND_LINE"]).toBe('"C:\\Program Files\\nodejs\\node.exe" plain "two words" ""');
    expect(env["PI_SUBAGENTS_RUN"]).toBe(marker);
  });

  describe("module search path", () => {
    const original = process.env["PSModulePath"];
    afterEach(() => {
      if (original === undefined) delete process.env["PSModulePath"];
      else process.env["PSModulePath"] = original;
    });

    it("passes the parent's PSModulePath through, and the launcher restores it and drops the carrier", () => {
      process.env["PSModulePath"] = "C:\\Modules;D:\\More";
      const { args, env } = launched("pi", []);
      const script = decoded(args);

      expect(env["PI_SUBAGENTS_PSMODULEPATH"]).toBe("C:\\Modules;D:\\More");
      expect(script).toContain(
        "SetEnvironmentVariable('PSModulePath', [Environment]::GetEnvironmentVariable('PI_SUBAGENTS_PSMODULEPATH'))",
      );
      expect(script).toContain("SetEnvironmentVariable('PI_SUBAGENTS_PSMODULEPATH', $null)");
      expect(script.indexOf("SetEnvironmentVariable('PSModulePath'")).toBeLessThan(script.indexOf("PiLaunch]::Run("));
    });

    it("leaves the carrier out when the parent has no PSModulePath, so the launcher removes the variable", () => {
      delete process.env["PSModulePath"];

      expect(launched("pi", []).env).not.toHaveProperty("PI_SUBAGENTS_PSMODULEPATH");
      expect(process.env["PSModulePath"]).toBeUndefined();
    });

    it("keeps the parent's own environment unchanged", () => {
      process.env["PSModulePath"] = "C:\\Modules";
      launched("pi", []);

      expect(process.env["PSModulePath"]).toBe("C:\\Modules");
      expect(process.env["PI_SUBAGENTS_PSMODULEPATH"]).toBeUndefined();
    });
  });

  it.each([
    ['say "hi"', '"say \\"hi\\""'],
    ["C:\\dir with space\\", '"C:\\dir with space\\\\"'],
    ["back\\slash", "back\\slash"],
    ['quote\\"d', '"quote\\\\\\"d"'],
    ["line\nbreak", '"line\nbreak"'],
  ])("quotes the argument %j so that it reaches the command unchanged", (argument, quoted) => {
    expect(launched("pi", [argument]).env["PI_SUBAGENTS_COMMAND_LINE"]).toBe(`pi ${quoted}`);
  });

  it("exits with a reserved code when it cannot start the command, and names that code to the caller", () => {
    const { args, launchFailureCode } = launched("pi", []);

    expect(launchFailureCode).toBe(0x4c4e4348);
    expect(decoded(args)).toMatch(new RegExp(`Failed to launch pi: .*\\s+exit ${launchFailureCode}\\s*\\}`, "s"));
  });

  it("starts the command directly where the marker in the environment suffices", () => {
    Object.defineProperty(process, "platform", { value: "linux" });

    expect(launched("pi", ["--mode", "json"])).toEqual({
      command: "pi",
      args: ["--mode", "json"],
      env: { PI_SUBAGENTS_RUN: marker },
    });
  });
});

describe("Windows termination", () => {
  it("stops the child and the processes that belong to it", async () => {
    list([1, 0, 1], [200, 1, 9_000_000], [201, 200, 9_000_100], [999, 1, 9_000_050], [370, 998, 9_000_300]);
    const child = fakeChild(200);
    const owned = trackOwnership(child, marker);
    await vi.waitFor(() => expect(owned.recorded).toEqual([200, 201]));
    jobMembers = [200, 201, 370];
    exitWhenLauncherIsKilled(child);

    await terminateProcessTree(child, undefined, owned);

    expect(targets()).toEqual(["200"]);
    expect(jobTerminations).toBe(1);
    expect(jobMembers).toEqual([]);
  });

  it("warns, and signals nothing beyond the launcher, when the job is unavailable", async () => {
    helperLines = ["error OpenProcess failed with error 5"];
    list([1, 0, 1], [200, 1, 9_000_000], [201, 200, 9_000_100], [370, 999, 9_000_300]);
    const child = fakeChild(200);
    const owned = trackOwnership(child, marker);
    await vi.waitFor(() => expect(owned.recorded).toEqual([200, 201]));
    exitWhenLauncherIsKilled(child);

    await expect(terminateProcessTree(child, undefined, owned)).rejects.toThrow(
      "Windows job object initialization failed: OpenProcess failed with error 5",
    );

    expect(targets()).toEqual(["200"]);
    expect(jobTerminations).toBe(0);
    expect(process.kill).not.toHaveBeenCalled();
  });

  it("warns with the helper's diagnostic when the job refuses to terminate, and signals nothing else", async () => {
    terminateError = "TerminateJobObject failed with error 5";
    list([1, 0, 1], [200, 1, 9_000_000], [201, 200, 9_000_100]);
    jobMembers = [200, 201];
    const child = fakeChild(200);
    const owned = trackOwnership(child, marker);
    await vi.waitFor(() => expect(owned.recorded).toEqual([200, 201]));
    exitWhenLauncherIsKilled(child);

    await expect(terminateProcessTree(child, undefined, owned)).rejects.toThrow(
      "Windows job object termination failed: TerminateJobObject failed with error 5",
    );

    expect(targets()).toEqual(["200"]);
    expect(jobTerminations).toBe(0);
    expect(process.kill).not.toHaveBeenCalled();
  });

  it("does not target a child that has already exited", async () => {
    list([200, 1, 9_000_000]);
    const child = fakeChild(200);
    exit(child);
    const owned = trackOwnership(child, marker);
    afterListing = () => exit(child);

    await terminateProcessTree(child, undefined, owned);

    expect(taskkilled).toEqual([]);
  });

  it.each([
    ["records exit code 1 as caused by cleanup when taskkill ended the launcher", 0, [1]],
    ["records no status as caused by cleanup when taskkill found the launcher already gone", 128, []],
  ])("%s", async (_expected, code, statuses) => {
    list([200, 1, 9_000_000]);
    taskkillOutcome = () => ({ code, removes: true });
    const child = fakeChild(200);
    exitWhenLauncherIsKilled(child);
    const caused = new Set<NodeJS.Signals | number>();

    await terminateProcessTree(child, undefined, trackOwnership(child, marker), caused);

    expect([...caused]).toEqual(statuses);
  });

  describe("after taskkill and the process handle both fail to stop the launcher", { timeout: 10_000 }, () => {
    it.each([
      ["records exit code 1 as caused by cleanup when the job ends the launcher", true, () => {}, [1]],
      ["records exit code 1 even if another member outlives the job", true, () => (survivors = [201]), [1]],
      ["records no status when the job refuses to terminate", true, () => (terminateError = "refused"), []],
      ["records no status when the launcher has exited but Node has not reported it yet", false, () => {}, []],
    ])("%s", async (_expected, alive, arrange, statuses) => {
      list([200, 1, 9_000_000], [201, 200, 9_000_100]);
      jobMembers = [200, 201];
      taskkillOutcome = () => ({ code: 1, removes: false });
      const child = fakeChild(200);
      vi.mocked(child.kill).mockImplementation((signal) => signal === 0 && alive);
      arrange();
      const caused = new Set<NodeJS.Signals | number>();

      await expect(terminateProcessTree(child, undefined, trackOwnership(child, marker), caused)).rejects.toThrow(
        /taskkill exited with code 1/,
      );

      expect([...caused]).toEqual(statuses);
    });
  });

  it("stops the launcher before it asks the job helper, which waits for a launcher that has not made the job", async () => {
    answerOnlyAfterTaskkill = true;
    list([1, 0, 1], [200, 1, 9_000_000]);
    const child = fakeChild(200);
    const owned = trackOwnership(child, marker);
    exitWhenLauncherIsKilled(child);

    await terminateProcessTree(child, undefined, owned);

    expect(targets()).toEqual(["200"]);
    expect(owned.failure).toBeUndefined();
  });

  it("reports a launcher it cannot stop, while still stopping it by the process handle", async () => {
    list([200, 1, 9_000_000]);
    const child = fakeChild(200);
    vi.mocked(child.kill).mockImplementation(() => {
      exit(child);
      return true;
    });
    const owned = trackOwnership(child, marker);
    mocks.spawn.mockImplementation((command: string) => {
      if (command === "powershell.exe") return fakeHelper();
      const killer = new EventEmitter();
      setImmediate(() => killer.emit("close", 1));
      return killer;
    });

    await expect(terminateProcessTree(child, undefined, owned)).rejects.toThrow(/taskkill exited with code 1/);

    expect(child.kill).toHaveBeenCalled();
  });

  describe("when the termination tool fails or does not take effect", () => {
    const tree = () => {
      list([1, 0, 1], [200, 1, 9_000_000], [201, 200, 9_000_100]);
      jobMembers = [200, 201];
      const child = fakeChild(200);
      exitWhenLauncherIsKilled(child);
      return { child, owned: trackOwnership(child, marker) };
    };

    it("stops a job member through the job, not by its pid, when taskkill fails, and still reports the failure", async () => {
      const { child, owned } = tree();
      await vi.waitFor(() => expect(owned.recorded).toEqual([200, 201]));
      taskkillOutcome = (pid) => (pid === 200 ? { code: 1, removes: false } : stops);

      await expect(terminateProcessTree(child, undefined, owned)).rejects.toThrow(/taskkill exited with code 1/);

      expect(targets()).toEqual(["200"]);
      expect(process.kill).not.toHaveBeenCalled();
      expect(jobMembers).toEqual([]);
    });

    it("stops through the job a member that survived a successful taskkill", async () => {
      const { child, owned } = tree();
      await vi.waitFor(() => expect(owned.recorded).toEqual([200, 201]));
      taskkillOutcome = () => ({ code: 0, removes: false });

      await terminateProcessTree(child, undefined, owned);

      expect(targets()).toEqual(["200"]);
      expect(jobMembers).toEqual([]);
    });

    it(
      "rejects, rather than report success, when a member outlives the job's termination",
      { timeout: 10_000 },
      async () => {
        const { child, owned } = tree();
        await vi.waitFor(() => expect(owned.recorded).toEqual([200, 201]));
        survivors = [201];

        await expect(terminateProcessTree(child, undefined, owned)).rejects.toThrow(/could not confirm.*201/);
        expect(jobTerminations).toBe(1);
      },
    );

    it("does not signal an unrelated process that took over the pid of a member while taskkill failed", async () => {
      const { child, owned } = tree();
      await vi.waitFor(() => expect(owned.recorded).toEqual([200, 201]));
      taskkillOutcome = () => {
        jobMembers = [];
        list([1, 0, 1], [201, 1, 9_500_000]);
        return { code: 1, removes: false };
      };

      await expect(terminateProcessTree(child, undefined, owned)).rejects.toThrow(/taskkill exited with code 1/);

      expect(process.kill).not.toHaveBeenCalled();
      expect(listing).toContainEqual([201, 1, 9_500_000]);
    });

    it("stops the members the job holds when taskkill and the process listing both fail", async () => {
      const { child, owned } = tree();
      await vi.waitFor(() => expect(owned.recorded).toEqual([200, 201]));
      taskkillOutcome = () => ({ code: 1, removes: false });
      mocks.execFile.mockImplementation((_file, _args, _options, callback) => callback(new Error("listing failed")));

      await expect(terminateProcessTree(child, undefined, owned)).rejects.toThrow(/taskkill exited with code 1/);

      expect(process.kill).not.toHaveBeenCalled();
      expect(jobMembers).toEqual([]);
    });
  });

  it("rejects within the time budget when taskkill never finishes, and releases the job helper", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    list([1, 0, 1], [200, 1, 9_000_000]);
    const child = fakeChild(200);
    const owned = trackOwnership(child, marker);
    mocks.spawn.mockImplementation(stalledTaskkill(() => exit(child)));

    const rejected = expect(terminateProcessTree(child, undefined, owned)).rejects.toThrow(/could not confirm/);
    await vi.advanceTimersByTimeAsync(8000);

    await rejected;
    expect(helpers.map(({ ended }) => ended)).toEqual([true]);
  });
});

describe("Windows termination when taskkill never finishes", () => {
  async function terminateWithStalledTaskkill() {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    list([1, 0, 1], [200, 1, 9_000_000], [201, 200, 9_000_100]);
    jobMembers = [200, 201];
    const child = fakeChild(200);
    const owned = trackOwnership(child, marker);
    await vi.advanceTimersByTimeAsync(10);
    mocks.spawn.mockImplementation((command: string) => (isPowerShell(command) ? fakeHelper() : new EventEmitter()));

    const outcome = terminateProcessTree(child, undefined, owned).then(
      () => undefined,
      (error: Error) => error,
    );
    await vi.advanceTimersByTimeAsync(10_000);
    return { failure: await outcome, owned };
  }

  it("still ends the job members through a responsive helper, and reports taskkill as unconfirmed", async () => {
    const { failure } = await terminateWithStalledTaskkill();

    expect(failure?.message).toMatch(/could not confirm that taskkill finished/);
    expect(terminateRequests).toBe(1);
    expect(jobMembers).toEqual([]);
    expect(process.kill).not.toHaveBeenCalled();
  });

  it("asks an unresponsive helper nothing destructive, and reports the failure within the budget", async () => {
    silentHelper = true;

    const { failure } = await terminateWithStalledTaskkill();

    expect(failure?.message).toMatch(/could not confirm that taskkill finished.*did not answer/);
    expect(memberQueries).toBeGreaterThan(0);
    expect(terminateRequests).toBe(0);
    expect(jobMembers).toEqual([200, 201]);
    expect(helpers.map(({ ended }) => ended)).toEqual([true]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("writes nothing to the helper once the result has returned", async () => {
    silentHelper = true;
    await terminateWithStalledTaskkill();
    const written = { members: memberQueries, terminates: terminateRequests };

    await vi.advanceTimersByTimeAsync(30_000);

    expect({ members: memberQueries, terminates: terminateRequests }).toEqual(written);
  });
});

describe("Windows cancellation of a run", () => {
  const agent = { name: "a", description: "", instructions: "", source: "global", filePath: "/a.md" } as const;
  const resolved = { model: undefined, thinkingLevel: undefined, tools: [] };

  /** A launcher that reports its spawn as Node does, and closes once it is told to. */
  function launcher(stdin: PassThrough | null = null) {
    const child = Object.assign(new EventEmitter(), {
      pid: 200,
      exitCode: null,
      signalCode: null,
      stdin,
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: vi.fn(),
      unref: vi.fn(),
    });
    setImmediate(() => child.emit("spawn"));
    const close = (code = 0) => {
      exit(child as never, code);
      child.stdout.end();
      child.stderr.end();
      setImmediate(() => child.emit("close", code, null));
    };
    return { child, close };
  }

  const startRun = (
    child: object,
    tool: (command: string, args: string[]) => object = spawnTool,
    instructions = "",
    history?: HistoryStore,
  ) => {
    mocks.spawn.mockImplementation((command: string, args: string[]) =>
      isPowerShell(command) && decoded(args).includes("PiLaunch") ? child : tool(command, args),
    );
    const controller = new AbortController();
    const running = runAgent({
      agent: { ...agent, instructions },
      task: "t",
      resolved,
      cwd: ".",
      signal: controller.signal,
      pi: { command: "pi", args: [] },
      ...(history && { history }),
    });
    return { running, cancel: controller.abort.bind(controller) };
  };

  it("keeps asking the job when the launcher closes during taskkill, and stops a member that appeared meanwhile", async () => {
    const { child, close } = launcher();
    list([1, 0, 1], [200, 1, 9_000_000]);
    jobMembers = [200];
    const run = startRun(child);
    await vi.waitFor(() => expect(memberQueries).toBeGreaterThan(0));
    list([1, 0, 1], [200, 1, 9_000_000], [370, 999, 9_000_300]);
    jobMembers = [200, 370];
    taskkillOutcome = (pid) => {
      if (pid === 200) close();
      return stops;
    };

    run.cancel();

    expect(await run.running).toMatchObject({ status: "cancelled" });
    expect(targets()).toEqual(["200"]);
    expect(jobMembers).toEqual([]);
    expect(helpers.map(({ ended }) => ended)).toEqual([true]);
  });

  it("waits for cleanup and warns when signalling the launcher fails after taskkill failed", async () => {
    const { child, close } = launcher();
    list([1, 0, 1], [200, 1, 9_000_000]);
    child.kill.mockImplementation(() => {
      setImmediate(() => child.emit("error", Object.assign(new Error("kill EPERM"), { code: "EPERM" })));
      setTimeout(close, 50);
      return false;
    });
    taskkillOutcome = () => ({ code: 1, removes: false });
    const run = startRun(child);
    await vi.waitFor(() => expect(memberQueries).toBeGreaterThan(0));

    run.cancel();

    const result = await run.running;
    expect(result.status).toBe("failed");
    expect(result.error).toMatch(/may still be running/i);
    expect(child.kill).toHaveBeenCalled();
  });

  it.each([
    ["the pipe failure when the job ends the launcher", "job termination", /^The instruction pipe failed: write EPIPE/],
    ["an independent exit during taskkill", "taskkill", /^pi exited with code 1/],
  ])("after a broken pipe and a failed taskkill, reports %s, with the cleanup warning", async (_name, end, error) => {
    const stdin = new PassThrough();
    const { child, close } = launcher(stdin);
    list([1, 0, 1], [200, 1, 9_000_000]);
    jobMembers = [200];
    child.kill.mockImplementation((signal) => signal === 0);
    taskkillOutcome = () => {
      if (end === "taskkill") close(1);
      return { code: 1, removes: false };
    };
    if (end === "job termination") onJobTermination = () => close(1);
    const run = startRun(child, spawnTool, "Review.");
    await vi.waitFor(() => expect(memberQueries).toBeGreaterThan(0));

    stdin.destroy(new Error("write EPIPE"));

    const result = await run.running;
    expect(result).toMatchObject({ status: "failed", error: expect.stringMatching(error) });
    expect(result.error).toMatch(/may still be running: taskkill exited with code 1/);
  });

  it("fails with the cleanup warning within the time budget when taskkill never finishes after the launcher exits", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { child, close } = launcher();
    list([1, 0, 1], [200, 1, 9_000_000]);
    const run = startRun(child, stalledTaskkill(close));
    await vi.advanceTimersByTimeAsync(10);

    run.cancel();
    await vi.advanceTimersByTimeAsync(8000);

    const result = await run.running;
    expect(result.status).toBe("failed");
    expect(result.error).toMatch(/may still be running/i);
  });

  it.each([
    ["leaves the saved session open when Pi outlives the launcher", "refused", "failed", [201], 0],
    ["completes the saved session once the job has ended Pi too", undefined, "cancelled", [], 1],
  ])("%s", async (_expected, refusal, status, stillRunning, completions) => {
    const { child, close } = launcher();
    list([1, 0, 1], [200, 1, 9_000_000], [201, 200, 9_000_100]);
    jobMembers = [200, 201];
    terminateError = refusal;
    taskkillOutcome = () => {
      close(1);
      return stops;
    };
    const session = fakeHistorySession();
    const run = startRun(child, spawnTool, "", { startSession: async () => session });
    await vi.waitFor(() => expect(memberQueries).toBeGreaterThan(0));

    run.cancel();

    expect((await run.running).status).toBe(status);
    expect(jobMembers).toEqual(stillRunning);
    expect(session.complete).toHaveBeenCalledTimes(completions);
  });

  it("ends the check of a history directory, and starts no other one and no child", async () => {
    mocks.execFile.mockImplementation((_file, _args, { signal }, callback) =>
      signal.addEventListener("abort", () => callback(signal.reason), { once: true }),
    );
    const onWarning = vi.fn();
    const history = createHistoryStore({ agentDir: await makeTempDir(), onWarning });
    const run = startRun({}, spawnTool, "", history);
    await vi.waitFor(() => expect(mocks.execFile).toHaveBeenCalled());

    run.cancel();

    expect((await run.running).status).toBe("cancelled");
    expect(mocks.execFile).toHaveBeenCalledOnce();
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(onWarning).not.toHaveBeenCalled();
  });
});

describe("Windows job helper", () => {
  const helperCode = () => {
    const helperArgs = mocks.spawn.mock.calls.find(([command]) => isPowerShell(command))?.[1] as string[];
    return decoded(helperArgs);
  };

  it("passes the launcher's pid, so that it stops waiting for a job once the launcher has exited without one", () => {
    const owned = trackOwnership(fakeChild(200), marker);
    owned.stop();

    const script = helperCode();
    expect(script).toContain("PiJob]::Open('Local\\pi-subagents-run', 25000, 200)");
    expect(script).toContain("gone = gone || WaitForSingleObject(launcher, 0) == 0");
    expect(script.indexOf("gone || WaitForSingleObject")).toBeLessThan(script.indexOf("OpenJobObject(0x000C"));
    expect(script).toContain("if (job == IntPtr.Zero) return");
  });

  it("opens the job with rights to query and terminate it, and accepts only a missing job as absent", () => {
    const owned = trackOwnership(fakeChild(200), marker);
    owned.stop();

    const script = helperCode();
    const QUERY = 0x0004;
    const TERMINATE = 0x0008;
    const access = Number(/OpenJobObject\((0x[0-9A-Fa-f]+),/.exec(script)?.[1]);
    expect(access & (QUERY | TERMINATE)).toBe(QUERY | TERMINATE);
    expect(script).toContain('Check(Marshal.GetLastWin32Error() == 2, "OpenJobObject")');
  });

  it("stops a helper that has not answered, so that a request already written is never executed", async () => {
    silentHelper = true;
    const owned = trackOwnership(fakeChild(200), marker);
    const abort = new AbortController();
    const pending = owned.terminateJob(abort.signal).catch(() => {});
    await vi.waitFor(() => expect(terminateRequests).toBe(1));
    abort.abort(new Error("deadline"));
    await pending;

    owned.stop();
    owned.stop();

    expect(helpers.map(({ ended, kills }) => ({ ended, kills }))).toEqual([{ ended: true, kills: 1 }]);
  });
});
