import { spawn } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, existsSync } from "node:fs";
import { chmod, mkdir, readdir, readFile, rename, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHistoryStore } from "../src/history.js";
import { runAgent } from "../src/runner.js";
import {
  DAY_MS,
  exposedIn,
  historyDirOf,
  openToEveryone,
  ownDirOf,
  recordOf,
  warningsOfCleanup,
  writtenSession,
} from "./support/history.js";
import { agentEnd, assistantEnd, jsonl, settled } from "./support/pi-events.js";
import { refuseTermination, suiteTimeout } from "./support/ownership.js";
import { onPlatform } from "./support/platform.js";
import { expectGone, stopOnFinish } from "./support/processes.js";
import { fakeHistorySession, runOptions, startUntilReady } from "./support/run-agent.js";
import { standInPi } from "./support/stand-in-pi.js";
import { makeTempDir } from "./support/temp-dir.js";

// Before the finish hooks, which could not stop a child whose signals are still refused.
afterEach(() => vi.restoreAllMocks());

describe("the record of a saved session", () => {
  it.each(["export", "", "."])("is not taken for one of the store when it is named '%s.record'", async (stem) => {
    const agentDir = await makeTempDir();
    const historyDir = historyDirOf(agentDir);
    const notes = jsonl({ pid: 1 }, { completedAt: 1 });
    // Joining an empty or dot stem gives the directory itself, so its pair would be beside the directory.
    const pair = [".record", ".jsonl"].map((suffix) => join(historyDir, stem) + suffix);
    const files = [...new Set([join(historyDir, `${stem}.record`), ...pair])];
    await mkdir(historyDir, { recursive: true });
    for (const file of files) await writeFile(file, notes);

    expect(await warningsOfCleanup(agentDir)).toEqual([]);

    expect(files.filter((file) => !existsSync(file))).toEqual([]);
  });

  it("is removed once it has expired, also without its session", async () => {
    const agentDir = await makeTempDir();
    const { file } = await writtenSession(agentDir);
    await rm(file);
    await writeFile(recordOf(file), jsonl({ pid: process.pid }, { completedAt: Date.now() - 4 * DAY_MS }));

    expect(await warningsOfCleanup(agentDir)).toEqual([]);

    expect(await readdir(dirname(file))).toEqual([]);
  });

  const process4DaysAgo = jsonl({ pid: 1 }, { completedAt: Date.now() - 4 * DAY_MS });
  it.each([
    ["has a last note that was cut off", process4DaysAgo.trimEnd()],
    ["has an empty line", process4DaysAgo.replace("\n", "\n\n")],
    ["has a completion time that no clock gives", `${jsonl({ pid: 1 })}{"completedAt":${"9".repeat(400)}}\n`],
    ["has a completion time that is no date", jsonl({ pid: 1 }, { completedAt: 8.64e15 + 1 })],
  ])("is kept with its session, after a warning, when it %s", async (_what, notes) => {
    const agentDir = await makeTempDir();
    const { file } = await writtenSession(agentDir);
    await writeFile(recordOf(file), notes);

    expect(await warningsOfCleanup(agentDir)).toEqual([expect.stringMatching(/history/)]);

    expect([file, recordOf(file)].filter((path) => !existsSync(path))).toEqual([]);
  });

  it("is not created again when it has disappeared before the task ends", async () => {
    const onWarning = vi.fn();
    const session = await createHistoryStore({ agentDir: await makeTempDir(), onWarning }).startSession();
    await rm(recordOf(session!.file));

    await session!.complete();

    expect(existsSync(recordOf(session!.file))).toBe(false);
    expect(onWarning.mock.calls).toEqual([[expect.stringMatching(/history/)]]);
  });
});

describe("createHistoryStore", () => {
  it.skipIf(process.platform === "win32").each([
    ["taskcrew", ownDirOf],
    ["taskcrew/history", historyDirOf],
  ])("leaves the access rights of a directory that took the place of %s as they are", async (_name, dirOf) => {
    const agentDir = await makeTempDir();
    const store = createHistoryStore({ agentDir, onWarning: vi.fn() });
    await store.startSession();
    await rename(dirOf(agentDir), `${dirOf(agentDir)}-moved`);
    await mkdir(historyDirOf(agentDir), { recursive: true });
    await openToEveryone(dirOf(agentDir));

    expect(await store.startSession()).toBeUndefined();

    expect(await exposedIn(dirOf(agentDir))).toEqual([dirOf(agentDir)]);
  });

  it("starts no session and does not warn once it is cancelled", async () => {
    const agentDir = await makeTempDir();
    const onWarning = vi.fn();

    expect(await createHistoryStore({ agentDir, onWarning }).startSession(AbortSignal.abort())).toBeUndefined();

    expect(onWarning).not.toHaveBeenCalled();
    expect(await readdir(agentDir)).toEqual([]);
  });

  it("warns once, without a claim about the tasks whose sessions it can start later", async () => {
    const agentDir = await makeTempDir();
    const onWarning = vi.fn();
    const store = createHistoryStore({ agentDir, onWarning });
    await writeFile(ownDirOf(agentDir), "Not a directory.");
    expect([await store.startSession(), await store.startSession()]).toEqual([undefined, undefined]);

    await rm(ownDirOf(agentDir));

    expect(await store.startSession()).toBeDefined();
    const warning = expect.stringMatching(/one or more tasks of this call run without saving/);
    expect(onWarning.mock.calls).toEqual([[warning]]);
  });
});

describe("cleanupHistory", () => {
  it("leaves an empty file for a session that it removes", async () => {
    const agentDir = await makeTempDir();
    const { file } = await writtenSession(agentDir);
    await writeFile(recordOf(file), jsonl({ pid: process.pid }, { completedAt: Date.now() - 4 * DAY_MS }));

    expect(await warningsOfCleanup(agentDir)).toEqual([]);
    expect(await warningsOfCleanup(agentDir)).toEqual([]);

    const marker = basename(file).replace(/\.jsonl$/, ".expired");
    expect(await readdir(historyDirOf(agentDir))).toEqual([marker]);
    expect(await readFile(join(historyDirOf(agentDir), marker), "utf8")).toBe("");
  });

  it("closes storage that was opened to other users before it removes anything", async () => {
    const agentDir = await makeTempDir();
    await writtenSession(agentDir);
    const ownDirs = [ownDirOf(agentDir), historyDirOf(agentDir)];
    for (const dir of ownDirs) await openToEveryone(dir);

    expect(await warningsOfCleanup(agentDir)).toEqual([]);

    expect((await Promise.all(ownDirs.map(exposedIn))).flat()).toEqual([]);
  });

  it("warns when the history directory is a link that leads nowhere", async () => {
    const agentDir = await makeTempDir();
    await mkdir(ownDirOf(agentDir));
    await symlink(join(agentDir, "missing"), historyDirOf(agentDir), "junction");

    expect(await warningsOfCleanup(agentDir)).toEqual([expect.stringMatching(/history/)]);

    expect(existsSync(join(agentDir, "missing"))).toBe(false);
  });
});

describe("an expired session of an interrupted task", () => {
  // Above the highest process ID of Linux, so /proc never lists it.
  const exitedPid = 2 ** 22 + 1;

  /** Its parent has exited. */
  async function interruptedSession(...childPids: number[]) {
    const agentDir = await makeTempDir();
    const session = await writtenSession(agentDir);
    const { file } = session;
    await writeFile(recordOf(file), jsonl(...[exitedPid, ...childPids].map((pid) => ({ pid }))));
    const lastActiveAt = new Date(Date.now() - 4 * DAY_MS);
    await utimes(file, lastActiveAt, lastActiveAt);
    return { agentDir, file, session };
  }

  it("is kept when its parent exited before it recorded the child", async () => {
    const { agentDir, file } = await interruptedSession();

    expect(await warningsOfCleanup(agentDir)).toEqual([]);

    expect([file, recordOf(file)].filter((path) => !existsSync(path))).toEqual([]);
  });

  // On Windows the launcher records the child, and root can write to a read-only file.
  const cannotFail = process.platform === "win32" || process.getuid?.() === 0;
  it.skipIf(cannotFail)("is kept when its parent could not record the child", async () => {
    const { agentDir, file, session } = await interruptedSession();
    await chmod(recordOf(file), 0o400);

    session.usedBy(process.pid);

    expect(await warningsOfCleanup(agentDir)).toEqual([]);
    expect([file, recordOf(file)].filter((path) => !existsSync(path))).toEqual([]);
  });

  it("is kept while its process answers signals without being listed in /proc, until its exit is certain", async () => {
    const { agentDir, file } = await interruptedSession(exitedPid);
    const kill = vi.spyOn(process, "kill").mockReturnValue(true);

    expect(await warningsOfCleanup(agentDir)).toEqual([]);
    expect([file, recordOf(file)].filter((path) => !existsSync(path))).toEqual([]);

    kill.mockRestore();
    expect(await warningsOfCleanup(agentDir)).toEqual([]);
    expect(existsSync(file)).toBe(false);
  });

  it.each([
    ["writes a last entry", (file: string) => appendFileSync(file, "{}\n")],
    ["records another process", (file: string) => appendFileSync(recordOf(file), jsonl({ pid: process.pid }))],
  ])("is kept without a warning when its process %s just before it exits", async (_what, write) => {
    const { agentDir, file } = await interruptedSession(exitedPid);
    vi.spyOn(process, "kill").mockImplementationOnce(() => {
      write(file);
      throw Object.assign(new Error("No such process"), { code: "ESRCH" });
    });

    expect(await warningsOfCleanup(agentDir)).toEqual([]);

    expect([file, recordOf(file)].filter((path) => !existsSync(path))).toEqual([]);
  });

  it.runIf(process.platform === "linux")("is removed when its process is a zombie", async () => {
    // The blocked parent never collects the exit of its child.
    const script = `const { pid } = require("node:child_process").spawn("true");
      require("node:fs").writeSync(1, String(pid));
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);`;
    const parent = spawn(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "inherit"] });
    stopOnFinish(parent);
    const [output] = await once(parent.stdout, "data");
    const pid = Number(output);
    await expectGone(pid);
    expect(() => process.kill(pid, 0)).not.toThrow();
    const { agentDir, file } = await interruptedSession(pid);

    expect(await warningsOfCleanup(agentDir)).toEqual([]);

    expect(existsSync(file)).toBe(false);
  });
});

describe("createHistoryStore on macOS", () => {
  // Elsewhere than on macOS, chmod cannot remove such a list, which stands in for a failure to do so.
  it.runIf(process.platform === "linux")("starts no session when it cannot remove that access", async () => {
    const agentDir = await makeTempDir();
    onPlatform("darwin");
    const onWarning = vi.fn();

    expect(await createHistoryStore({ agentDir, onWarning }).startSession()).toBeUndefined();

    expect(onWarning.mock.calls).toEqual([[expect.stringMatching(/history/)]]);
    const created = await readdir(ownDirOf(agentDir), { recursive: true });
    expect(created.filter((name) => /\.(record|jsonl)$/.test(name))).toEqual([]);
  });
});

describe("runAgent with a history store", suiteTimeout, () => {
  const replying = () => standInPi([{ stdout: jsonl(assistantEnd("Looks good"), agentEnd(), settled()) }]);

  it("passes the session to the child, and records the child and its end", async () => {
    const agentDir = await makeTempDir();
    const onWarning = vi.fn();
    const standIn = await replying();

    const result = await runAgent(runOptions(standIn, { history: createHistoryStore({ agentDir, onWarning }) }));

    expect(result).toMatchObject({ status: "completed", output: "Looks good" });
    const { args, pid } = await standIn.readInvocation();
    expect(args).not.toContain("--no-session");
    const file = args[args.indexOf("--session") + 1]!;
    expect(await readdir(historyDirOf(agentDir))).toEqual([basename(recordOf(file))]);
    const notes = (await readFile(recordOf(file), "utf8")).trim().split("\n");
    expect(notes.map((note) => JSON.parse(note))).toEqual([
      { pid: process.pid },
      { pid },
      { completedAt: expect.any(Number) },
    ]);
    expect(onWarning).not.toHaveBeenCalled();
  });

  it("starts a child that saves nothing when the store gives no session", async () => {
    const standIn = await replying();

    const result = await runAgent(runOptions(standIn, { history: { startSession: async () => undefined } }));

    expect(result.status).toBe("completed");
    expect((await standIn.readInvocation()).args).toContain("--no-session");
  });

  it.skipIf(process.platform === "win32")("leaves the session of a child that outlives cleanup open", async () => {
    const standIn = await standInPi([{ ready: true }, { hang: true }]);
    await refuseTermination({ ...standIn, leafPidFile: join(standIn.dir, "pi.pid") });
    const session = fakeHistorySession();
    const { running, abort } = await startUntilReady(standIn, { history: { startSession: async () => session } });

    abort();

    expect((await running).error).toMatch(/may still be running/);
    expect(session.usedBy.mock.calls).toEqual([[(await standIn.readInvocation()).pid]]);
    expect(session.complete).not.toHaveBeenCalled();
  });

  it("starts no child when it is cancelled while the session is being prepared", async () => {
    const standIn = await replying();
    const controller = new AbortController();
    const session = fakeHistorySession();
    const startSession = async () => {
      controller.abort();
      return session;
    };

    const result = await runAgent(runOptions(standIn, { signal: controller.signal, history: { startSession } }));

    expect(result.status).toBe("cancelled");
    expect(existsSync(standIn.invocationFile)).toBe(false);
    expect(session.complete).toHaveBeenCalledOnce();
  });
});
