import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { appendFile, rename, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanupHistory } from "../src/history-cleanup.js";
import {
  DAY_MS,
  historyDirOf,
  historyHome,
  JSON_AGENT,
  ownDirOf,
  recordOf,
  replyTo,
  RPC_AGENT,
  writtenSession,
} from "./support/history.js";
import { patient } from "./support/inspection.js";
import { jsonl, sessionHeader } from "./support/pi-events.js";
import { expectStoppedAtRemoval, startNaming } from "./support/processes.js";
import { makeTempDir, writeFileIn } from "./support/temp-dir.js";

const slow = { timeout: 60_000 };
const windows = process.platform === "win32";
const onDay = (day: number) => new Date(Date.now() + day * DAY_MS);
const historyWarning = expect.stringMatching(/^TaskCrew: .*history/i);

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("expired child sessions at startup", slow, () => {
  /** Kills a parent during its task, and returns the task's session and the children it left. */
  async function interruptTask(home: Awaited<ReturnType<typeof historyHome>>) {
    home.hold("Review auth");
    const parent = await home.openParent();
    void parent.delegate({ agent: JSON_AGENT, task: "Review auth" });
    const file = await home.childSessionOf("Review auth");
    return { file, children: await parent.kill() };
  }

  it.each([
    ["14 days by default", 14, {}],
    ["the configured 3 days", 3, { retentionDays: 3 }],
  ])("are removed %s after completion, whenever they were started or read", async (_name, days, retention) => {
    const completionDay = 10;
    const home = await historyHome({ history: { enabled: true, ...retention } });
    const release = home.hold("Review auth");
    const parent = await home.openParent();
    const delegated = parent.delegate({ agent: RPC_AGENT, task: "Review auth" });
    const file = await home.childSessionOf("Review auth");
    home.setDay(completionDay);
    release();
    expect(await delegated).toEqual({ text: replyTo("Review auth"), isError: false });
    await parent.close();
    // The file system has its own clock, which the shifted one does not move.
    const completedAt = onDay(completionDay);
    await utimes(file, completedAt, completedAt);

    home.setDay(completionDay + days - 1);
    await home.restart();
    expect(existsSync(file)).toBe(true);

    const { mtime } = await stat(file);
    await utimes(file, onDay(completionDay + days), mtime);
    home.setDay(completionDay + days + 1);
    await home.restart();
    expect(existsSync(file)).toBe(false);
  });

  it("are removed without touching a running task's session or files of others", async () => {
    const home = await historyHome({ history: { enabled: true } });
    await home.delegateOnce({ agent: JSON_AGENT, task: "Review auth" });
    const expired = await home.childSessionOf("Review auth");
    const release = home.hold("Review billing");
    const busyParent = await home.openParent();
    const delegated = busyParent.delegate({ agent: RPC_AGENT, task: "Review billing" });
    const active = await home.childSessionOf("Review billing");
    const listed = await SessionManager.listAll();
    const parentSession = listed.find(({ firstMessage }) => firstMessage.includes("Review auth"));
    const unrelated = [
      await writeFileIn(dirname(expired), "notes.txt", "My notes."),
      await writeFileIn(dirname(expired), "2026-01-01T00-00-00-000Z_s1.jsonl", jsonl(sessionHeader)),
      parentSession!.path,
    ];
    const contents = unrelated.map((file) => readFileSync(file, "utf8"));

    home.setDay(40);
    await home.restart();

    expect(existsSync(expired)).toBe(false);
    expect(existsSync(active)).toBe(true);
    expect(unrelated.map((file) => readFileSync(file, "utf8"))).toEqual(contents);
    release();
    expect(await delegated).toEqual({ text: replyTo("Review billing"), isError: false });
    await vi.waitFor(() => expect(readFileSync(active, "utf8")).toContain(replyTo("Review billing")), patient);
  });

  it("are removed the configured days after the last activity of an interrupted task", async () => {
    const lastActiveDay = 10;
    const home = await historyHome({ history: { enabled: true, retentionDays: 3 } });
    const { file, children } = await interruptTask(home);
    await children.stop();
    const lastActiveAt = onDay(lastActiveDay);
    vi.setSystemTime(lastActiveAt);
    SessionManager.open(file).appendMessage({ role: "user", content: "Go on", timestamp: Date.now() });
    vi.useRealTimers();
    await utimes(file, lastActiveAt, lastActiveAt);

    home.setDay(lastActiveDay + 2);
    await home.restart();
    expect(existsSync(file)).toBe(true);

    home.setDay(lastActiveDay + 4);
    await home.restart();
    expect(existsSync(file)).toBe(false);
  });

  it("are kept while an interrupted task still runs without its parent, and removed once it has ended", async ({
    annotate,
  }) => {
    const home = await historyHome({ history: { enabled: true } });
    const { file, children } = await interruptTask(home);

    home.setDay(40);
    await home.restart();
    const survivors = children.running();
    // Windows may end a child with its parent, which leaves no running task to protect.
    if (windows && survivors.length === 0) await annotate("The child did not outlive its parent.");
    else {
      expect(survivors).toHaveLength(1);
      expect(existsSync(file)).toBe(true);
    }

    await children.stop();
    await home.restart();
    expect(existsSync(file)).toBe(false);
  });

  it("are still removed, but not before their time, after the user turned history off", async () => {
    const home = await historyHome({ history: { enabled: true } });
    await home.delegateOnce({ agent: JSON_AGENT, task: "Review auth" });
    const file = await home.childSessionOf("Review auth");
    await home.configure({ history: { enabled: false, retentionDays: 3 } });

    home.setDay(2);
    await home.delegateOnce({ agent: JSON_AGENT, task: "Review billing" });
    expect(home.childSessions().map((saved) => saved.file)).toEqual([file]);

    home.setDay(4);
    await home.restart();
    expect(existsSync(file)).toBe(false);
  });
});

describe("a killed parent in these tests", slow, () => {
  it("leaves no child behind once a test ends, and unrelated processes running", async () => {
    const fixtureStarted = expectStoppedAtRemoval();
    const home = await historyHome();
    home.hold("Review auth");
    const parent = await home.openParent();
    void parent.delegate({ agent: JSON_AGENT, task: "Review auth" });
    await vi.waitFor(() => expect(home.childRequests("Review auth")).toHaveLength(1), patient);
    const children = (await parent.kill()).running();
    fixtureStarted(home.cwd, children, startNaming(home.cwd));

    if (!windows) expect(children).toHaveLength(1);
  });
});

describe("cleanupHistory", () => {
  async function completedSession(agentDir: string) {
    const session = await writtenSession(agentDir);
    await session.complete();
    return session.file;
  }

  /** Runs the cleanup on a later day, and returns its warnings. */
  async function cleanUpAfter(days: number, agentDir: string) {
    const onWarning = vi.fn<(message: string) => void>();
    vi.setSystemTime(onDay(days));
    await cleanupHistory({ agentDir, retentionDays: 3, onWarning });
    vi.useRealTimers();
    return onWarning.mock.calls.flat();
  }

  it("removes a session once its days are over, but not one that is still running", async () => {
    const agentDir = await makeTempDir();
    const completed = await completedSession(agentDir);
    const { file: running } = await writtenSession(agentDir);

    expect(await cleanUpAfter(2, agentDir)).toEqual([]);
    expect([completed, running].map((file) => existsSync(file))).toEqual([true, true]);

    expect(await cleanUpAfter(4, agentDir)).toEqual([]);
    expect([completed, running].map((file) => existsSync(file))).toEqual([false, true]);
  });

  it("removes an expired session whose last entry was cut off", async () => {
    const agentDir = await makeTempDir();
    const file = await completedSession(agentDir);
    await appendFile(file, '{"type":"message","mess');

    await cleanUpAfter(4, agentDir);

    expect(existsSync(file)).toBe(false);
  });

  it("does not fail when everything in the directory is corrupt", async () => {
    const agentDir = await makeTempDir();
    await completedSession(agentDir);
    const entries = readdirSync(historyDirOf(agentDir), { recursive: true, withFileTypes: true });
    for (const entry of entries.filter((entry) => entry.isFile())) {
      await writeFile(join(entry.parentPath, entry.name), "{ not a session");
    }

    await expect(cleanUpAfter(4, agentDir)).resolves.toBeDefined();
  });

  const ownProcess = { pid: process.pid };
  const completion = { completedAt: Date.now() };
  it.each([
    ["is empty", []],
    ["is no object", [null]],
    ["names no process", [completion]],
    ["has no valid completion time", [ownProcess, { completedAt: "yesterday" }]],
    ["holds more than its notes", [{ ...ownProcess, job: "export" }, completion]],
    ["names a negative process ID", [{ pid: -1 }, completion]],
    ["names process ID 0", [{ pid: 0 }, completion]],
    // Windows has the widest process IDs, of 32 bits.
    ["names a process ID that no system gives", [{ pid: 2 ** 32 }, completion]],
    ["names such a process ID without a completion", [{ pid: 2 ** 32 }]],
    ["repeats its completion", [ownProcess, completion, completion]],
    ["has two completion times", [ownProcess, { completedAt: completion.completedAt - DAY_MS }, completion]],
    ["names a process after its completion", [ownProcess, completion, ownProcess]],
    ["starts with its completion", [completion, ownProcess]],
  ])("warns and keeps an expired session whose record %s, but removes the others", async (_what, notes) => {
    const agentDir = await makeTempDir();
    const [doubtful, valid] = [await completedSession(agentDir), await completedSession(agentDir)];
    await writeFile(recordOf(doubtful), jsonl(...notes));

    expect(await cleanUpAfter(4, agentDir)).toEqual([historyWarning]);

    expect([doubtful, valid, recordOf(valid)].map((file) => existsSync(file))).toEqual([true, false, false]);
    expect(readFileSync(recordOf(doubtful), "utf8")).toBe(jsonl(...notes));
  });

  it("keeps an interrupted session when the system does not tell whether its process is running", async () => {
    const agentDir = await makeTempDir();
    const { file } = await writtenSession(agentDir);
    vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("Not permitted"), { code: "EPERM" });
    });

    expect(await cleanUpAfter(4, agentDir)).toEqual([]);

    expect(existsSync(file)).toBe(true);
  });

  it("leaves the former subagents/history alone", async () => {
    const agentDir = await makeTempDir();
    const id = randomUUID();
    const former = [".record", ".jsonl"].map((suffix) => `subagents/history/${id}${suffix}`);
    for (const file of former) await writeFileIn(agentDir, file, jsonl(ownProcess, completion));
    const current = await completedSession(agentDir);

    expect(await cleanUpAfter(4, agentDir)).toEqual([]);

    expect(former.map((file) => existsSync(join(agentDir, file)))).toEqual([true, true]);
    expect(existsSync(current)).toBe(false);
  });

  it.skipIf(windows)("warns and removes nothing when another user owns its storage", async () => {
    const agentDir = await makeTempDir();
    const file = await completedSession(agentDir);
    // Only root can give a directory away, so this user becomes another one instead.
    vi.spyOn(process, "getuid").mockReturnValue(process.getuid!() + 1);

    expect(await cleanUpAfter(4, agentDir)).toEqual([historyWarning]);

    expect(existsSync(file)).toBe(true);
  });

  it.each([
    ["taskcrew/history", historyDirOf],
    ["taskcrew", ownDirOf],
  ])("warns and removes nothing elsewhere when a link takes the place of %s", async (_name, dirOf) => {
    const agentDir = await makeTempDir();
    const file = await completedSession(agentDir);
    const elsewhere = join(await makeTempDir(), "moved");
    await rename(dirOf(agentDir), elsewhere);
    await symlink(elsewhere, dirOf(agentDir), "junction");

    expect(await cleanUpAfter(4, agentDir)).toEqual([historyWarning]);

    expect(existsSync(join(elsewhere, relative(dirOf(agentDir), file)))).toBe(true);
  });

  it("removes nothing outside the agent directory when a link takes the place of an expired session", async () => {
    const agentDir = await makeTempDir();
    const file = await completedSession(agentDir);
    const elsewhere = await makeTempDir();
    const notes = await writeFileIn(elsewhere, "notes.txt", "My notes.");
    await rm(file);
    await symlink(elsewhere, file, "junction");

    await cleanUpAfter(4, agentDir);

    expect(existsSync(notes)).toBe(true);
  });

  it("warns when it cannot read the directory, but not when there is no history yet", async () => {
    const agentDir = await makeTempDir();
    expect(await cleanUpAfter(4, agentDir)).toEqual([]);

    await writeFileIn(ownDirOf(agentDir), "history", "Not a directory.");
    expect(await cleanUpAfter(4, agentDir)).toEqual([historyWarning]);
  });
});
