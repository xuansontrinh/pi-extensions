import { execFile } from "node:child_process";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { chmod, link, mkdir, readdir, rm, stat, symlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { KeybindingsManager, TUI_KEYBINDINGS, visibleWidth, type KeybindingsConfig } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG, loadConfig, saveConfig, type SettingsChange } from "../src/config.js";
import { powershellPath } from "../src/process-ownership.js";
import { NO_COLORS } from "../src/renderer.js";
import { openSettings } from "../src/settings.js";
import type { SubagentConfig } from "../src/types.js";
import { ENTER } from "./support/activity.js";
import { closeSettings, openToEveryone, ownDirOf, settingsOf } from "./support/history.js";
import { KEYS, patient, plain } from "./support/inspection.js";
import {
  canDenyAccess,
  denyAccess,
  linkSettings,
  settingsHome,
  settingsLockPath,
  writeSettings,
} from "./support/settings.js";
import { makeTempDir, withPendingWork, writeFileIn } from "./support/temp-dir.js";

/** Files that seem to belong to another user, because only root can give one away. */
const foreign = vi.hoisted(() => new Set<unknown>());
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const lstat = async (path: string, options?: object) => {
    const stats = await actual.lstat(path, options);
    return foreign.has(path) ? Object.assign(stats, { uid: Number(stats.uid) + 1 }) : stats;
  };
  return { ...actual, lstat };
});
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, renameSync: vi.fn(actual.renameSync), writeFileSync: vi.fn(actual.writeFileSync) };
});

const windows = process.platform === "win32";
const run = promisify(execFile);
const full: SettingsChange = { board: { mode: "full" } };

const letOthersWrite = (agentDir: string) =>
  windows ? openToEveryone(ownDirOf(agentDir)) : chmod(settingsOf(agentDir), 0o666);

const savedIn = (agentDir: string) => JSON.parse(readFileSync(settingsOf(agentDir), "utf8"));

describe("saveConfig", () => {
  it("creates the file with only the change, closed to other users", async () => {
    const agentDir = await makeTempDir();

    expect(await saveConfig({ agentDir, change: full })).toEqual({
      ...DEFAULT_CONFIG,
      board: { ...DEFAULT_CONFIG.board, mode: "full" },
    });

    expect(savedIn(agentDir)).toEqual(full);
    if (!windows) expect((await stat(settingsOf(agentDir))).mode & 0o077).toBe(0);
  });

  it("does not make settings trusted that were not when they were loaded", async () => {
    const { agentDir } = await settingsHome({ history: { enabled: true } });
    const problem = "other users could change them";

    expect((await saveConfig({ agentDir, change: full, problem })).history.problem).toBe(problem);
  });

  type Home = Awaited<ReturnType<typeof settingsHome>>;
  const everywhere: [string, RegExp, (home: Home) => unknown][] = [
    ["other users can change it", /other users can change/, ({ agentDir }) => letOthersWrite(agentDir)],
  ];
  const onUnix: typeof everywhere = [
    ["another user owns it", /another user owns/, ({ file }) => foreign.add(file)],
    [
      "another user made it a link",
      /another user owns/,
      async ({ file }) => {
        await linkSettings(file);
        foreign.add(file);
      },
    ],
    [
      "other users can change what it leads to",
      /other users can change/,
      async ({ file }) => chmod(await linkSettings(file), 0o666),
    ],
  ];
  it.each(windows ? everywhere : [...everywhere, ...onUnix])(
    "refuses a file, and leaves it alone, if %s by now",
    async (_reason, refusal, distrust) => {
      const home = await settingsHome({ history: { enabled: true } });
      const before = readFileSync(home.file, "utf8");
      await distrust(home);

      await expect(saveConfig({ agentDir: home.agentDir, change: full })).rejects.toThrow(refusal);

      expect(readFileSync(home.file, "utf8")).toBe(before);
    },
  );

  // Creating a link to a file needs extra rights on Windows.
  it.each(windows ? ["itself"] : ["itself", "behind a link"])(
    "keeps the settings, and leaves nothing else, if the disk is full: the file %s",
    async (place) => {
      const { agentDir, file } = await settingsHome({ theme: "teal" });
      const target = place === "itself" ? file : await linkSettings(file);
      vi.mocked(writeFileSync).mockImplementationOnce((path) => {
        writeFileSync(path, "{");
        throw new Error("ENOSPC: no space left on device");
      });

      await expect(saveConfig({ agentDir, change: full })).rejects.toThrow(/ENOSPC/);

      expect(readFileSync(file, "utf8")).toBe('{"theme":"teal"}');
      expect(await readdir(dirname(target))).toHaveLength(1);
    },
  );

  it.skipIf(windows)("keeps the access rights of the file", async () => {
    const { agentDir, file } = await settingsHome({});
    const target = await linkSettings(file);
    const acl = process.platform === "linux" && existsSync("/usr/bin/setfacl");
    await chmod(target, 0o640);
    if (acl) await run("/usr/bin/setfacl", ["-m", "u:65534:r,g::-", target]);
    const rights = async () => {
      const { mode, uid, gid } = await stat(target);
      return { mode, uid, gid, acl: acl && (await run("/usr/bin/getfacl", ["-p", target])).stdout };
    };
    const before = await rights();

    await saveConfig({ agentDir, change: full });

    expect(savedIn(agentDir)).toEqual(full);
    expect(await rights()).toEqual(before);
  });

  it.runIf(windows)("keeps the access rules that the user gave the file", async () => {
    const { agentDir, file } = await settingsHome({});
    const user = `${process.env.USERDOMAIN}\\${process.env.USERNAME}`;
    await run("icacls.exe", [file, "/inheritance:r", "/grant:r", `${user}:F`, "*S-1-5-18:F", "*S-1-5-32-545:R"]);
    const script =
      "[IO.FileInfo]::new($env:CHECKED_PATH).GetAccessControl('Access').GetSecurityDescriptorSddlForm('Access')";
    const rules = async () => {
      const env = { ...process.env, CHECKED_PATH: file };
      const { stdout } = await run(powershellPath(), ["-NoProfile", "-NonInteractive", "-Command", script], { env });
      const [, isProtected, entries] = /^D:(P?)\w*(\(.*\))$/.exec(stdout.trim()) ?? [];
      return { isProtected, entries };
    };
    const before = await rules();
    expect(before).toEqual({ isProtected: "P", entries: expect.stringContaining(";;;BU)") });

    await saveConfig({ agentDir, change: full });

    expect(savedIn(agentDir)).toEqual(full);
    expect(await rules()).toEqual(before);
  });

  it("keeps the changes of two saves at once", async () => {
    const { agentDir } = await settingsHome({ history: { enabled: true } });

    await Promise.all([
      saveConfig({ agentDir, change: { history: { enabled: false } } }),
      saveConfig({ agentDir, change: full }),
    ]);

    expect(savedIn(agentDir)).toEqual({ history: { enabled: false }, ...full });
  });

  it.each(["replaced", "created"])("keeps what another Pi saves just before the file is %s", async (how) => {
    const agentDir = await makeTempDir();
    if (how === "replaced") await writeSettings(agentDir, { history: { enabled: true } });
    vi.mocked(writeFileSync).mockImplementationOnce((path, content, options) => {
      writeFileSync(path, content, options);
      writeFileSync(settingsOf(agentDir), '{"history":{"enabled":false}}', { mode: 0o600 });
    });

    const config = await saveConfig({ agentDir, change: full });

    expect(config.history.enabled).toBe(false);
    expect(savedIn(agentDir)).toEqual({ history: { enabled: false }, ...full });
    expect(await readdir(ownDirOf(agentDir))).toEqual(["settings.json"]);
  });

  describe("while another Pi has the lock", { timeout: 30_000 }, () => {
    async function lockedHome() {
      const home = await settingsHome({ history: { enabled: true } });
      const lock = await settingsLockPath(home.file);
      writeFileSync(lock, "");
      return { ...home, lock };
    }

    it("waits for it, and keeps what that one saves", async () => {
      const { agentDir, file, lock } = await lockedHome();
      vi.mocked(writeFileSync).mockClear();
      await withPendingWork(async (track) => {
        const saving = saveConfig({ agentDir, change: full }).then((config) => {
          expect(config.history.enabled).toBe(false);
        });
        track(saving, () => rm(lock));
        const attempts = () => vi.mocked(writeFileSync).mock.calls.filter(([path]) => path === lock);
        await vi.waitFor(() => expect(attempts()).not.toEqual([]), patient);

        writeFileSync(file, '{"history":{"enabled":false}}');
      });
      expect(savedIn(agentDir)).toEqual({ history: { enabled: false }, ...full });
      expect(await readdir(ownDirOf(agentDir))).toEqual(["settings.json"]);
    });

    it("refuses, names the lock and leaves both files alone if it stays", async () => {
      const { agentDir, file, lock } = await lockedHome();

      await expect(saveConfig({ agentDir, change: full })).rejects.toThrow(lock);

      expect(readFileSync(file, "utf8")).toBe('{"history":{"enabled":true}}');
      expect((await readdir(ownDirOf(agentDir))).toSorted()).toEqual(["settings.json", "settings.json.lock"]);
    });
  });

  it("has the lock while it replaces the file, and gives it back if that fails", async () => {
    const { agentDir, file } = await settingsHome({});
    let wasLocked = false;
    vi.mocked(renameSync).mockImplementationOnce(() => {
      wasLocked = existsSync(`${file}.lock`);
      throw new Error("EPERM: the file is in use");
    });

    await expect(saveConfig({ agentDir, change: full })).rejects.toThrow(/EPERM/);

    expect(wasLocked).toBe(true);
    expect(await readdir(ownDirOf(agentDir))).toEqual(["settings.json"]);
  });

  it("refuses to separate the file from another hard link", async () => {
    const { agentDir, file } = await settingsHome({});
    await link(file, join(await makeTempDir(), "dotfile.json"));

    await expect(saveConfig({ agentDir, change: full })).rejects.toThrow(/more than one hard link/);

    expect(readFileSync(file, "utf8")).toBe("{}");
  });

  it("keeps every digit of the numbers that it does not change", async () => {
    const numbers = '"id":1234567890123456789,"list":[0.10,-0,1e400]';
    const { agentDir, file } = await settingsHome(`{${numbers},"maxBatchSize":3.0,"board":{${numbers}}}`);

    const { maxBatchSize } = await saveConfig({ agentDir, change: { ...full, maxConcurrency: 2 } });

    expect(maxBatchSize).toBe(3);
    expect(readFileSync(file, "utf8").replace(/\s/g, "")).toBe(
      `{${numbers},"maxBatchSize":3.0,"board":{${numbers},"mode":"full"},"maxConcurrency":2}`,
    );
  });

  it("changes nothing if the file has become invalid since it was loaded", async () => {
    const { agentDir, file } = await settingsHome({ maxConcurrency: 0 });

    await expect(saveConfig({ agentDir, change: { maxConcurrency: 2 } })).rejects.toThrow(/maxConcurrency/);

    expect(readFileSync(file, "utf8")).toBe('{"maxConcurrency":0}');
  });
});

describe("the settings panel", () => {
  interface PanelOptions {
    height?: number;
    width?: number;
    bindings?: KeybindingsConfig;
    unavailable?: string;
  }

  function openPanel(agentDir: string, { height = 30, width = 100, bindings = {}, unavailable }: PanelOptions = {}) {
    const saved: SubagentConfig[] = [];
    const onClose = vi.fn();
    const panel = openSettings({
      agentDir,
      height: () => height,
      width: () => width,
      theme: NO_COLORS,
      keybindings: new KeybindingsManager(TUI_KEYBINDINGS, bindings),
      onSaved: async (config) => void saved.push(config),
      unavailableReason: () => unavailable,
      onChange: () => undefined,
      onClose,
      onLateRefusal: () => undefined,
    });
    const rows = () => plain(panel.render(width)).split("\n");
    return {
      saved,
      onClose,
      rows,
      resize: (columns: number) => (width = columns),
      screen: () => rows().join("\n"),
      press: (...keys: string[]) => keys.forEach((key) => panel.handleInput(key)),
      loaded: () => vi.waitFor(() => expect(rows().join("\n")).toContain("❯"), patient),
    };
  }

  it("keeps both execution choices usable in eight rows without saving the current choice again", async () => {
    const { agentDir } = await settingsHome({ subagentExecution: "foreground" });
    const { loaded, press, screen, saved } = openPanel(agentDir, { width: 60, height: 8 });
    await loaded();
    press(...Array<string>(5).fill(KEYS.down), ENTER);
    expect(screen()).toMatch(/› Foreground ✓/);
    press(ENTER, ENTER, KEYS.up);
    expect(screen()).toMatch(/› Background/);
    press(ENTER);
    await vi.waitFor(() => expect(saved.map(({ subagentExecution }) => subagentExecution)).toEqual(["background"]));
    expect(savedIn(agentDir)).toEqual({ subagentExecution: "background" });
  });

  it.each([60, 110])("keeps both command warnings visible in eight rows at %i columns", async (width) => {
    const { loaded, press, screen, saved } = openPanel(await makeTempDir(), {
      width,
      height: 8,
      unavailable: "No Bash",
    });
    await loaded();
    press(...Array<string>(6).fill(KEYS.down), ENTER, KEYS.down, ENTER);
    const dialog = screen().replace(/\s+/g, " ");
    expect(dialog).toContain("Enable managed commands?");
    expect(dialog).toContain(
      "In compatible sessions, TaskCrew can run local commands without asking you to approve each one.",
    );
    expect(dialog).toContain("Rules that protect only Pi’s Bash tool may not apply.");
    expect(dialog).toContain("› Cancel");
    press(KEYS.down, ENTER);
    await vi.waitFor(() => expect(saved[0]?.commands.enabled).toBe(true), patient);
  });

  it("refuses Enable between a width reduction and the next render", async () => {
    const { loaded, press, screen, resize, saved } = openPanel(await makeTempDir(), { width: 110, height: 8 });
    await loaded();
    press(...Array<string>(6).fill(KEYS.down), ENTER, KEYS.down, ENTER);
    expect(screen()).toContain("› Cancel");
    press(KEYS.down);
    expect(screen()).toContain("› Enable");
    resize(20);
    press(ENTER);
    expect(screen()).toContain("Resize");
    resize(110);
    expect(screen()).toContain("› Cancel");
    expect(saved).toEqual([]);
  });

  it("cannot confirm commands when the complete warnings do not fit", async () => {
    const { loaded, press, screen, saved } = openPanel(await makeTempDir(), { width: 60, height: 5 });
    await loaded();
    press(...Array<string>(6).fill(KEYS.down), ENTER, KEYS.down, ENTER);
    expect(screen()).toContain("Resize");
    press(KEYS.down, ENTER);
    expect(screen()).toContain("Resize");
    press(KEYS.escape);
    expect(screen()).toMatch(/Managed commands +Off/);
    expect(saved).toEqual([]);
  });

  it("says that it reads the file until it has, and can be left meanwhile", async () => {
    const { screen, press, onClose, loaded } = openPanel(await makeTempDir());

    expect(screen()).toContain("Reading the settings…");
    press(ENTER, KEYS.escape);
    expect(onClose).toHaveBeenCalledOnce();
    await loaded();
  });

  it("goes on from the latest choice when Enter is pressed again before the first one is saved", async () => {
    const agentDir = await makeTempDir();
    const { press, saved, loaded } = openPanel(agentDir);
    await loaded();

    press(KEYS.down, ENTER, ENTER, ENTER);

    await vi.waitFor(() => expect(saved.map(({ board }) => board.maxTasks)).toEqual([3, 5, 8]), patient);
    expect(savedIn(agentDir)).toEqual({ board: { maxTasks: 8 } });
  });

  it("edits the number that was confirmed last, also before that is saved", async () => {
    const { press, saved, screen, loaded } = openPanel(await makeTempDir());
    await loaded();

    press(KEYS.down, KEYS.down, KEYS.down, ENTER, "\x7f", "1", "2", ENTER, ENTER);
    expect(screen()).toMatch(/Max concurrent crew members +\[12 /);
    press(ENTER);

    await vi.waitFor(() => expect(saved.map(({ maxConcurrency }) => maxConcurrency)).toEqual([12, 12]), patient);
  });

  const obstructions: [string, RegExp, (agentDir: string) => Promise<unknown>][] = [
    [
      "a file is in place of the directory",
      /taskcrew is not a directory/,
      (agentDir) => writeFileIn(agentDir, "taskcrew", ""),
    ],
  ];
  if (!windows) {
    const makePipe = async (agentDir: string) => {
      await mkdir(ownDirOf(agentDir));
      await run("mkfifo", [settingsOf(agentDir)]);
    };
    obstructions.push(
      ["a pipe is in place of the file", /settings\.json is not a regular file/, makePipe],
      [
        "a link to itself is in place of the directory",
        /ELOOP|too many symbolic links/i,
        (agentDir) => symlink(ownDirOf(agentDir), ownDirOf(agentDir)),
      ],
    );
  }
  if (canDenyAccess) {
    const closeDirectory = async (agentDir: string) => {
      await mkdir(ownDirOf(agentDir));
      await denyAccess(ownDirOf(agentDir));
    };
    obstructions.push(["the directory cannot be opened", /EACCES|permission denied/i, closeDirectory]);
  }
  it.each(obstructions)("shows no settings while %s, and leaves it there", async (_what, problem, obstruct) => {
    const agentDir = await makeTempDir();
    await obstruct(agentDir);
    const { press, screen } = openPanel(agentDir);

    await vi.waitFor(() => expect(screen().replace(/\s+/g, " ")).toMatch(problem), patient);
    press(ENTER);

    expect(screen()).not.toContain("Save child sessions");
    await expect(saveConfig({ agentDir, change: full })).rejects.toThrow(problem);
    expect((await loadConfig({ agentDir })).history.problem).toMatch(problem);
  });

  it("shows why a change could not be saved, and the value that still applies", async () => {
    const { agentDir, file } = await settingsHome({ maxConcurrency: 2 });
    const { press, screen, saved, loaded } = openPanel(agentDir);
    await loaded();
    await writeSettings(agentDir, "{");

    press(ENTER);

    await vi.waitFor(() => expect(screen()).toMatch(/✗ .*settings\.json/), patient);
    expect(screen()).toMatch(/Board mode +Compact/);
    expect(screen()).not.toContain("✓ Saved");
    expect([saved, readFileSync(file, "utf8")]).toEqual([[], "{"]);
  });

  it("applies no history settings that another user wrote while it is open, even once the file is closed", async () => {
    const agentDir = await makeTempDir();
    const { press, screen, saved, loaded } = openPanel(agentDir);
    await loaded();
    await writeSettings(agentDir, { history: { enabled: true } });
    await letOthersWrite(agentDir);

    press(ENTER);
    await vi.waitFor(() => expect(screen().replace(/\s+/g, " ")).toContain("✗ other users can change"), patient);
    expect(screen()).toMatch(/Save child sessions +Off/);
    expect(saved).toEqual([]);

    await closeSettings(agentDir);
    press(ENTER);
    await vi.waitFor(() => expect(saved).toHaveLength(1), patient);
    expect(saved[0]!.history.problem).toMatch(/other users can change/);
  });

  it("uses the keys that the user configured for Pi, and names them", async () => {
    const agentDir = await makeTempDir();
    const bindings = { "tui.select.down": "j", "tui.select.up": "k", "tui.select.cancel": "q" } as const;
    const { press, screen, onClose, loaded } = openPanel(agentDir, { bindings });
    await loaded();

    press("j", "j", "k", KEYS.down);
    expect(screen()).toMatch(/^❯ +Visible tasks/m);
    expect(screen()).toMatch(/^k Up +j Down +Enter Change +q Back$/m);
    press("j", "j", ENTER);
    expect(screen()).toContain("Enter a positive whole number. q keeps the previous value.");
    press("q", "q");
    expect(onClose).toHaveBeenCalledOnce();
    expect(existsSync(settingsOf(agentDir))).toBe(false);
  });

  it("names no key to leave a number if there is none", async () => {
    const { press, screen, loaded } = openPanel(await makeTempDir(), { bindings: { "tui.select.cancel": [] } });
    await loaded();

    press(KEYS.down, KEYS.down, KEYS.down, ENTER);

    expect(screen()).toMatch(/^Enter a positive whole number\. *$/m);
  });

  it.each([1, 2, 3, 5, 9, 14, 18, 24, 40])(
    "fits a view of %i rows and keeps the selected setting there",
    async (height) => {
      const { press, rows, screen } = openPanel(await makeTempDir(), { height, width: 40 });
      // The lowest view has no room for a marker to wait for.
      await vi.waitFor(() => expect(screen()).toMatch(/Enter Change +Esc/), patient);

      for (const _step of Array(7)) {
        const shown = rows();
        expect(shown).toHaveLength(height);
        expect(shown.filter((row) => visibleWidth(row) > 40)).toEqual([]);
        expect(shown.at(-1)).toMatch(/Esc\S* Back$/);
        if (height > 1) expect(shown.filter((row) => row.startsWith("❯"))).toHaveLength(1);
        press(KEYS.down);
      }
    },
  );
});
