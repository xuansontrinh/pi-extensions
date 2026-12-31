import { execFile } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { chmod, mkdir, readdir, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { dirname, join, sep } from "node:path";
import { promisify } from "node:util";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { createHistoryStore } from "../src/history.js";
import { textOf } from "./support/delegation.js";
import {
  becomeOtherUser,
  closeSettings,
  DAY_MS,
  exposedIn,
  historyDirOf,
  historyHome,
  JSON_AGENT,
  openToEveryone,
  ownDirOf,
  recordOf,
  replyTo,
  RPC_AGENT,
  settingsOf,
  writtenSession,
} from "./support/history.js";
import { interactiveContext, loadFromPi, patient } from "./support/inspection.js";
import { messageText } from "./support/local-pi.js";
import { jsonl } from "./support/pi-events.js";
import { settingsHome } from "./support/settings.js";
import { makeTempDir, writeFileIn } from "./support/temp-dir.js";

const slow = { timeout: 60_000 };
const enabled = { history: { enabled: true } };
const bothModes = [RPC_AGENT, JSON_AGENT];
const batch = (round: string) => ({
  tasks: bothModes.map((agent) => ({ agent, task: `${round} review by ${agent}` })),
});
const completedBatch = (round: string) =>
  batch(round).tasks.map(({ agent, task }) => ({ agent, status: "completed", output: replyTo(task) }));

const historyWarning = expect.stringMatching(/^TaskCrew: .*history/i);
const ownDirs = [
  ["taskcrew/history", historyDirOf],
  ["taskcrew", ownDirOf],
] as const;
const exposedOwnDirs = async (agentDir: string) =>
  (await Promise.all(ownDirs.map(([, dirOf]) => exposedIn(dirOf(agentDir))))).flat();

type Home = Awaited<ReturnType<typeof historyHome>>;

/** Starts the extension in this process, with children that are real Pi processes. */
async function startParent(home: Home, sessionManager: SessionManager) {
  const originalScript = process.argv[1]!;
  process.argv[1] = home.options.pi!.args[0]!;
  onTestFinished(() => void (process.argv[1] = originalScript));
  const pi = await loadFromPi(home);
  const notify = vi.fn();
  const ctx = { ...interactiveContext(home.cwd), sessionManager };
  Object.assign(ctx.ui, { notify });
  for (const handler of pi.extension.handlers.get("session_start") ?? []) {
    await handler({ type: "session_start", reason: "startup" }, ctx as never);
  }
  return { pi, notify, run: (task: string) => pi.execute({ agent: RPC_AGENT, task }, ctx) };
}

async function expectInspectable(home: Home, { pi, run }: Awaited<ReturnType<typeof startParent>>, task: string) {
  const release = home.hold(task);
  const running = run(task);
  await vi.waitFor(() => expect(home.childRequests(task)).toHaveLength(1), patient);
  const inspector = await pi.openInspector(home);
  await inspector.view();
  expect(inspector.screen()).toContain("▶ Running");
  release();
  expect(textOf(await running)).toBe(replyTo(task));
  expect(inspector.screen()).toContain(replyTo(task));
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("the history settings", () => {
  const load = async (settings: Record<string, unknown>) => loadConfig(await settingsHome(settings));

  it("default to no history when the file is absent", async () => {
    expect(await loadConfig({ agentDir: await makeTempDir() })).toMatchObject({
      history: { enabled: false, retentionDays: 14 },
    });
  });

  it.each([
    [{ maxConcurrency: 2 }, { maxConcurrency: 2, history: { enabled: false, retentionDays: 14 } }],
    [{ history: {} }, { history: { enabled: false, retentionDays: 14 } }],
    [{ history: { enabled: true } }, { history: { enabled: true, retentionDays: 14 } }],
    [{ history: { retentionDays: 3 } }, { history: { enabled: false, retentionDays: 3 } }],
    [{ history: { enabled: true, retentionDays: 1 } }, { history: { enabled: true, retentionDays: 1 } }],
  ])("read %j with a default for each one left out", async (settings, config) => {
    expect(await load(settings)).toMatchObject(config);
  });

  it.each([
    ["history", true],
    ["history", null],
    ["history", []],
    ["enabled", "true"],
    ["enabled", 1],
    ["enabled", null],
    ["retentionDays", 0],
    ["retentionDays", -14],
    ["retentionDays", 1.5],
    ["retentionDays", "14"],
    ["retentionDays", null],
  ])("reject %s set to %j with an error that names the setting and the file", async (setting, value) => {
    const namesBoth = new RegExp(`^(?=.*taskcrew[\\\\/]settings\\.json)(?=.*\\b${setting}\\b)`);

    await expect(load({ history: setting === "history" ? value : { [setting]: value } })).rejects.toThrow(namesBoth);
  });
});

describe("opting in to child history", slow, () => {
  it("needs the user's own settings, not those of the project or the former subagents.json", async () => {
    const home = await historyHome();
    for (const file of [".pi/taskcrew/settings.json", ".pi/subagents.json"]) {
      await writeFileIn(home.cwd, file, JSON.stringify(enabled));
    }
    await writeFileIn(home.agentDir, "subagents.json", JSON.stringify(enabled));

    const { text, isError, completion } = await home.delegateOnce(batch("First"));
    expect({ receipt: JSON.parse(text), isError }).toMatchObject({ receipt: { background: true }, isError: false });
    for (const { output } of completedBatch("First")) expect(completion).toContain(output);
    expect(home.childSessions()).toEqual([]);

    await home.configure(enabled);
    await home.delegateOnce(batch("Second"));
    expect(home.childSessions()).toHaveLength(2);
  });

  it.each([
    ["without", undefined],
    ["with", "unused.jsonl"],
  ])("saves nothing for a temporary parent %s a filename, but its running tasks can be inspected", async (_, name) => {
    const home = await historyHome(enabled);
    const temporary = SessionManager.inMemory(home.cwd);
    if (name) temporary.setSessionFile(join(home.cwd, name));
    expect(temporary.getSessionFile()).toEqual(name && join(home.cwd, name));

    await expectInspectable(home, await startParent(home, temporary), "Review auth");
    expect(home.childSessions()).toEqual([]);

    const persistent = await startParent(home, SessionManager.create(home.cwd, home.parentSessions));
    await persistent.run("Review billing");
    await home.childSessionOf("Review billing");
  });
});

describe("saved child sessions", slow, () => {
  it("are separate native sessions, each started fresh, for RPC and JSON children", async () => {
    const home = await historyHome(enabled);

    for (const round of ["First", "Second"]) {
      expect(JSON.parse((await home.delegateOnce(batch(round))).text)).toEqual(completedBatch(round));
    }

    const tasks = ["First", "Second"].flatMap((round) => batch(round).tasks.map(({ task }) => task));
    const sessions = home.childSessions().map(({ session }) => session);
    expect(new Set(sessions.map((session) => session.getSessionId())).size).toBe(tasks.length);
    const conversations = sessions.map((session) =>
      messageTexts(session).filter(({ role }) => role === "user" || role === "assistant"),
    );
    expect(conversations).toHaveLength(tasks.length);
    expect(conversations).toEqual(
      expect.arrayContaining(
        tasks.map((task) => [
          { role: "user", text: `Task: ${task}` },
          { role: "assistant", text: replyTo(task) },
        ]),
      ),
    );
    for (const task of tasks) {
      expect(home.childRequests(task).map((request) => messageText(request, "user"))).toEqual([[`Task: ${task}`]]);
    }
  });

  it("stay in their own directory, out of the sessions that Pi lists", async () => {
    const home = await historyHome(enabled);

    await home.delegateOnce(batch("First"));

    const saved = home.childSessions().map(({ file }) => file);
    expect(saved).toHaveLength(2);
    expect(saved.filter((file) => !file.startsWith(historyDirOf(home.agentDir) + sep))).toEqual([]);
    const listed = [...(await SessionManager.listAll()), ...(await SessionManager.list(home.cwd))];
    expect(new Set(listed.map(({ firstMessage }) => firstMessage))).toEqual(new Set([JSON.stringify(batch("First"))]));
  });

  it("are closed to other users while the tasks run and after, in an agent directory left open to them", async () => {
    const home = await historyHome(enabled);
    await closeSettings(home.agentDir);
    await openToEveryone(home.agentDir);
    await openToEveryone(ownDirOf(home.agentDir));
    const { mode } = await stat(home.agentDir);
    const { tasks } = batch("First");
    const releases = tasks.map(({ task }) => home.hold(task));
    const parent = await home.openParent();
    const delegated = parent.delegate({ tasks });
    for (const { task } of tasks) await home.childSessionOf(task);

    expect(await exposedOwnDirs(home.agentDir)).toEqual([]);

    releases.forEach((release) => release());
    expect(JSON.parse((await delegated).text)).toEqual(completedBatch("First"));
    expect(await exposedOwnDirs(home.agentDir)).toEqual([]);
    expect(await exposedIn(home.agentDir)).toContain(home.agentDir);
    expect((await stat(home.agentDir)).mode).toBe(mode);
    expect(parent.notices().filter(({ notifyType }) => notifyType === "warning")).toEqual([]);
  });

  /** Does nothing when another user could not, because replacing a directory takes access to the one that holds it. */
  async function replaceAsOtherUser(dir: string, target: string) {
    const holder = dirname(dir);
    if (!(await exposedIn(holder)).includes(holder)) return;
    await rename(dir, `${dir}-moved`);
    await symlink(target, dir, "junction");
  }

  it("cannot be redirected by another user who tries to replace their directory while the tasks run", async () => {
    const home = await historyHome(enabled);
    const elsewhere = await makeTempDir();
    await closeSettings(home.agentDir);
    await openToEveryone(ownDirOf(home.agentDir));
    const { tasks } = batch("First");
    const releases = tasks.map(({ task }) => home.hold(task));
    const parent = await home.openParent();
    const delegated = parent.delegate({ tasks });
    for (const { task } of tasks) await home.childSessionOf(task);

    await replaceAsOtherUser(historyDirOf(home.agentDir), elsewhere);
    releases.forEach((release) => release());

    expect(JSON.parse((await delegated).text)).toEqual(completedBatch("First"));
    await parent.close();
    expect(await readdir(elsewhere)).toEqual([]);
    const saved = home.childSessions();
    expect(saved.filter(({ file }) => dirname(file) !== historyDirOf(home.agentDir))).toEqual([]);
    const replies = saved.flatMap(({ session }) => messageTexts(session).filter(({ role }) => role === "assistant"));
    expect(replies.map(({ text }) => text).toSorted()).toEqual(tasks.map(({ task }) => replyTo(task)).toSorted());
  });
});

describe("a problem with the history storage", slow, () => {
  const obstruct = (home: Home) => writeFileIn(ownDirOf(home.agentDir), "history", "Not a directory.");

  it("is a warning when nothing can be saved, and each task still runs once", async () => {
    const home = await historyHome(enabled);
    await obstruct(home);

    const { text, isError, notices } = await home.delegateOnce(batch("First"));

    expect({ replies: JSON.parse(text), isError }).toEqual({ replies: completedBatch("First"), isError: false });
    expect(notices).toContainEqual(expect.objectContaining({ notifyType: "warning", message: historyWarning }));
    for (const { task } of batch("First").tasks) expect(home.childRequests(task)).toHaveLength(1);
  });

  it("leaves running tasks open to inspection, and saves their sessions nowhere else", async () => {
    const home = await historyHome(enabled);
    const obstacle = await obstruct(home);
    const parent = await startParent(home, SessionManager.create(home.cwd, home.parentSessions));
    parent.notify.mockClear();

    await expectInspectable(home, parent, "Review auth");

    expect(parent.notify.mock.calls).toEqual([[historyWarning, "warning"]]);
    expect(home.childSessions()).toEqual([]);
    expect(readFileSync(obstacle, "utf8")).toBe("Not a directory.");
  });

  it("lasts over restarts while other users can change the settings, and ends once they cannot", async () => {
    const home = await historyHome({ history: { enabled: true, retentionDays: 1 } });
    const { file: expired } = await writtenSession(home.agentDir);
    await writeFile(recordOf(expired), jsonl({ pid: 1 }, { completedAt: Date.now() - 2 * DAY_MS }));
    const start = () => startParent(home, SessionManager.create(home.cwd, home.parentSessions));
    await openToEveryone(ownDirOf(home.agentDir));
    // Only on Windows do the settings inherit that access.
    if (process.platform !== "win32") await chmod(settingsOf(home.agentDir), 0o666);

    for (const task of ["First review", "Second review"]) {
      const parent = await start();
      await expectInspectable(home, parent, task);
      expect(parent.notify.mock.calls).toEqual([
        [expect.stringContaining("managed commands are unavailable for this session"), "warning"],
        [expect.stringContaining("could not check for expired history"), "warning"],
        [expect.stringContaining("without saving their history"), "warning"],
      ]);
      expect(home.childSessions().map(({ file }) => file)).toEqual([expired]);
    }

    await closeSettings(home.agentDir);
    const parent = await start();
    await parent.run("Third review");
    expect(parent.notify).not.toHaveBeenCalled();
    expect(existsSync(expired)).toBe(false);
    await home.childSessionOf("Third review");
  });

  it.each(bothModes)("does not change the result when the session of a running %s task disappears", async (agent) => {
    const home = await historyHome(enabled);
    const release = home.hold("Review auth");
    const parent = await home.openParent();
    const delegated = parent.delegate({ agent, task: "Review auth" });
    rmSync(await home.childSessionOf("Review auth"));
    release();

    expect(await delegated).toEqual({ text: replyTo("Review auth"), isError: false });
    expect(home.childRequests("Review auth")).toHaveLength(1);
  });
});

describe("createHistoryStore", () => {
  it("gives each session its own file, also in directories that were open to other users", async () => {
    const agentDir = await realpath(await makeTempDir());
    const historyDir = historyDirOf(agentDir);
    await mkdir(historyDir, { recursive: true });
    for (const dir of [ownDirOf(agentDir), historyDir]) await openToEveryone(dir);
    expect(await exposedOwnDirs(agentDir)).toEqual(expect.arrayContaining([ownDirOf(agentDir), historyDir]));

    const files = [await writtenSession(agentDir), await writtenSession(agentDir)].map(({ file }) => file);

    expect(new Set(files).size).toBe(2);
    expect(files.filter((file) => !file.startsWith(historyDir + sep))).toEqual([]);
    expect(await exposedOwnDirs(agentDir)).toEqual([]);
  });

  it("saves sessions in an agent directory that the user has replaced with a link", async () => {
    const agentDir = join(await makeTempDir(), "agent");
    await symlink(await makeTempDir(), agentDir, "junction");

    const { file } = await writtenSession(agentDir);

    expect(await readdir(historyDirOf(agentDir))).toHaveLength(2);
    expect(dirname(await realpath(file))).toBe(await realpath(historyDirOf(agentDir)));
  });

  describe.each(ownDirs)("with %s", (_name, dirOf) => {
    it.each([
      ["a file", (dir: string) => writeFile(dir, "Not a directory.")],
      // A junction is the link that Windows lets every user create.
      ["a link", (dir: string, elsewhere: string) => symlink(elsewhere, dir, "junction")],
    ])("replaced by %s warns once for a batch and starts no session", async (_what, obstruct) => {
      const agentDir = await makeTempDir();
      const elsewhere = await makeTempDir();
      await mkdir(dirname(dirOf(agentDir)), { recursive: true });
      await obstruct(dirOf(agentDir), elsewhere);
      const onWarning = vi.fn();
      const store = createHistoryStore({ agentDir, onWarning });

      expect(await Promise.all([store.startSession(), store.startSession()])).toEqual([undefined, undefined]);

      expect(onWarning.mock.calls).toEqual([[historyWarning]]);
      expect(await readdir(elsewhere)).toEqual([]);
    });

    it.each([
      ["a link", (dir: string, elsewhere: string) => symlink(elsewhere, dir, "junction")],
      ["another directory", (dir: string) => mkdir(dir)],
    ])("replaced by %s between two sessions warns once and starts no more", async (_what, replace) => {
      const agentDir = await makeTempDir();
      const elsewhere = await makeTempDir();
      const onWarning = vi.fn();
      const store = createHistoryStore({ agentDir, onWarning });
      expect(await store.startSession()).toBeDefined();
      await rename(dirOf(agentDir), `${dirOf(agentDir)}-moved`);
      await replace(dirOf(agentDir), elsewhere);

      expect([await store.startSession(), await store.startSession()]).toEqual([undefined, undefined]);

      expect(onWarning.mock.calls).toEqual([[historyWarning]]);
      expect(await readdir(elsewhere)).toEqual([]);
    });

    it("opened to other users between two sessions closes it again", async () => {
      const agentDir = await makeTempDir();
      const onWarning = vi.fn();
      const store = createHistoryStore({ agentDir, onWarning });
      await store.startSession();
      await openToEveryone(dirOf(agentDir));

      expect(await store.startSession()).toBeDefined();

      expect(await exposedOwnDirs(agentDir)).toEqual([]);
      expect(onWarning).not.toHaveBeenCalled();
    });
  });

  it.skipIf(process.platform === "win32")("warns and starts no session when another user owns it", async () => {
    const agentDir = await makeTempDir();
    await writtenSession(agentDir);
    becomeOtherUser();
    const onWarning = vi.fn();

    expect(await createHistoryStore({ agentDir, onWarning }).startSession()).toBeUndefined();

    expect(onWarning.mock.calls).toEqual([[historyWarning]]);
  });

  it.runIf(process.platform === "darwin")("drops the access that its directories inherit on macOS", async () => {
    const agentDir = await makeTempDir();
    const run = promisify(execFile);
    const grant = "everyone allow list,search,read,readattr,file_inherit,directory_inherit";
    await run("/bin/chmod", ["+a", grant, agentDir]);
    const listing = async (path: string) => (await run("/bin/ls", ["-lde", path])).stdout;

    const { file } = await writtenSession(agentDir);

    for (const path of [ownDirOf(agentDir), historyDirOf(agentDir), file, recordOf(file)]) {
      expect(await listing(path)).not.toMatch(/ allow /);
    }
    expect(await listing(agentDir)).toMatch(/everyone.* allow /);
  });

  it.each([
    ["missing", (file: string) => rm(file)],
    ["corrupt", (file: string) => writeFile(file, "{ not a session")],
  ])("completes a session whose file is %s", async (_state, damage) => {
    const session = await writtenSession(await makeTempDir());
    await damage(session.file);

    await expect(session.complete()).resolves.toBeUndefined();
  });
});

function messageTexts(session: SessionManager) {
  return session.getEntries().flatMap((entry) => {
    if (entry.type !== "message" || !("content" in entry.message)) return [];
    const { role, content } = entry.message;
    const text =
      typeof content === "string"
        ? content
        : content.map((block) => (block.type === "text" ? block.text : "")).join("");
    return [{ role, text }];
  });
}
