import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG, loadConfig } from "../src/config.js";
import {
  becomeOtherUser,
  closeSettings,
  DAY_MS,
  exposedIn,
  historyHome,
  JSON_AGENT,
  openToEveryone,
  ownDirOf,
  recordOf,
  replyTo,
  settingsOf,
  writtenSession,
} from "./support/history.js";
import { jsonl } from "./support/pi-events.js";
import { linkSettings, settingsHome } from "./support/settings.js";

const slow = { timeout: 60_000 };
const run = promisify(execFile);
const windows = process.platform === "win32";
const settings = { maxConcurrency: 2, history: { enabled: true, retentionDays: 1 } };
const settingsWithDefaults = {
  ...DEFAULT_CONFIG,
  ...settings,
};

afterEach(() => vi.restoreAllMocks());

const letOthersWrite = (file: string) =>
  windows ? run("icacls.exe", [file, "/grant", "*S-1-5-32-545:M"]) : chmod(file, 0o666);

describe("the history settings", () => {
  it("are trusted when the user owns them, and their directory is closed to other users", async () => {
    const { agentDir } = await settingsHome(settings);
    await closeSettings(agentDir);
    await openToEveryone(ownDirOf(agentDir));

    expect(await loadConfig({ agentDir })).toEqual(settingsWithDefaults);

    expect(await exposedIn(ownDirOf(agentDir))).toEqual([]);
  });

  // Creating a link to a file needs extra rights on Windows.
  describe.skipIf(windows)("behind a link", () => {
    it("are trusted, and neither the file nor its directory changes", async () => {
      const { agentDir, file } = await settingsHome(settings);
      const target = await linkSettings(file);
      await openToEveryone(ownDirOf(agentDir));
      const modes = () => Promise.all([target, dirname(target)].map(async (path) => (await stat(path)).mode));
      const before = await modes();

      expect(await loadConfig({ agentDir })).toEqual(settingsWithDefaults);

      expect(await modes()).toEqual(before);
      expect(await exposedIn(ownDirOf(agentDir))).toEqual([]);
    });

    it("are not replaced by the defaults when the link leads nowhere", async () => {
      const { agentDir, file } = await settingsHome(settings);
      await rm(await linkSettings(file));

      await expect(loadConfig({ agentDir })).rejects.toThrow(/taskcrew\/settings\.json/);
    });
  });

  async function replaceByLink(path: string) {
    await rename(path, `${path}-moved`);
    await symlink(`${path}-moved`, path, "junction");
  }

  type Home = Awaited<ReturnType<typeof settingsHome>>;
  const everywhere: [string, (home: Home) => unknown][] = [
    ["other users can change them", ({ file }) => letOthersWrite(file)],
    ["a link takes the place of their directory", ({ agentDir }) => replaceByLink(ownDirOf(agentDir))],
  ];
  const onUnix: typeof everywhere = [
    ["other users can change what a link leads to", async ({ file }) => letOthersWrite(await linkSettings(file))],
    ["another user owns them", becomeOtherUser],
  ];
  const cases = windows ? everywhere : [...everywhere, ...onUnix];
  it.each(cases)("are never trusted while %s, but the limits still apply", async (_reason, distrust) => {
    const home = await settingsHome(settings);
    await distrust(home);

    // What the first start does to the directory must not make the second one trust them.
    for (const _start of [1, 2]) {
      const config = await loadConfig(home);
      const problem = expect.stringMatching(/taskcrew|settings\.json/);
      expect(config).toMatchObject({ maxConcurrency: 2, history: { problem } });
    }
  });

  it.runIf(process.platform === "linux" && existsSync("/usr/bin/setfacl"))(
    "are not trusted when an access control list lets another user write them",
    async () => {
      const { agentDir, file } = await settingsHome(settings);
      await run("/usr/bin/setfacl", ["-m", "u:65534:rw", file]);

      expect((await loadConfig({ agentDir })).history.problem).toMatch(/other users can change/);
    },
  );

  const unusable: [string, (file: string) => unknown][] = [["are not trusted", letOthersWrite]];
  if (!windows) {
    const replaceByPipe = async (file: string) => {
      await rm(file);
      await run("mkfifo", [file]);
    };
    unusable.push(
      ["are a pipe", replaceByPipe],
      ["are a link to a pipe", async (file) => replaceByPipe(await linkSettings(file))],
    );
  }
  it.each(unusable)("neither save nor remove history when they %s, and the task still runs", slow, async (_, spoil) => {
    const home = await historyHome({ ...settings, subagentExecution: "background" });
    await spoil(settingsOf(home.agentDir));
    const { file: expired } = await writtenSession(home.agentDir);
    await writeFile(recordOf(expired), jsonl({ pid: 1 }, { completedAt: Date.now() - 4 * DAY_MS }));

    const { text, isError, notices, completion } = await home.delegateOnce({ agent: JSON_AGENT, task: "Review auth" });

    expect({ receipt: JSON.parse(text), isError }).toMatchObject({ receipt: { background: true }, isError: false });
    expect(completion).toContain(replyTo("Review auth"));
    expect(home.childSessions().map(({ file }) => file)).toEqual([expired]);
    const refusal = notices.find(({ message }) => /managed commands|taskcrew_command/i.test(message ?? ""));
    if (spoil === letOthersWrite) {
      expect(refusal).toMatchObject({
        notifyType: "warning",
        message: expect.stringContaining(settingsOf(home.agentDir)),
      });
    }
    expect(
      notices.filter((notice) => notice !== refusal).map(({ notifyType, message }) => [notifyType, message]),
    ).toEqual([
      ["warning", expect.stringMatching(/^TaskCrew: could not check for expired history: .*settings\.json/)],
      ["warning", expect.stringMatching(/^TaskCrew: .* without saving their history: .*settings\.json/)],
    ]);
  });
});
