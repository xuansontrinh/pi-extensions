import { execFile } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { chmod, link, readdir, rename, rm, stat, symlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { KeybindingsManager, TUI_KEYBINDINGS, visibleWidth, type KeybindingsConfig } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG, saveConfig, type SettingsChange } from "../src/config.js";
import { NO_COLORS } from "../src/renderer.js";
import { openSettings } from "../src/settings.js";
import type { SubagentConfig } from "../src/types.js";
import { ENTER } from "./support/activity.js";
import { closeSettings, openToEveryone, ownDirOf, settingsOf } from "./support/history.js";
import { KEYS, patient, plain } from "./support/inspection.js";
import { makeTempDir, writeFileIn } from "./support/temp-dir.js";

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
  return { ...actual, writeFileSync: vi.fn(actual.writeFileSync) };
});

const windows = process.platform === "win32";
const run = promisify(execFile);
const full: SettingsChange = { board: { mode: "full" } };

const letOthersWrite = (agentDir: string) =>
  windows ? openToEveryone(ownDirOf(agentDir)) : chmod(settingsOf(agentDir), 0o666);

/** Moves the settings elsewhere and links to them. */
async function linkSettings(file: string) {
  const target = join(await makeTempDir(), "dotfile.json");
  await rename(file, target);
  await symlink(target, file);
  return target;
}

async function homeWith(settings: object) {
  const agentDir = await makeTempDir();
  const file = await writeFileIn(agentDir, "taskcrew/settings.json", JSON.stringify(settings));
  return { agentDir, file };
}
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
    const { agentDir } = await homeWith({ history: { enabled: true } });
    const problem = "other users could change them";

    expect((await saveConfig({ agentDir, change: full, problem })).history.problem).toBe(problem);
  });

  type Home = Awaited<ReturnType<typeof homeWith>>;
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
      const home = await homeWith({ history: { enabled: true } });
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
      const { agentDir, file } = await homeWith({ theme: "teal" });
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
    const { agentDir, file } = await homeWith({});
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

  it("refuses to separate the file from another hard link", async () => {
    const { agentDir, file } = await homeWith({});
    await link(file, join(await makeTempDir(), "dotfile.json"));

    await expect(saveConfig({ agentDir, change: full })).rejects.toThrow(/more than one hard link/);

    expect(readFileSync(file, "utf8")).toBe("{}");
  });

  it("keeps every digit of the numbers that it does not change", async () => {
    const agentDir = await makeTempDir();
    const numbers = '"id":1234567890123456789,"list":[0.10,-0,1e400]';
    const file = await writeFileIn(
      agentDir,
      "taskcrew/settings.json",
      `{${numbers},"maxBatchSize":3.0,"board":{${numbers}}}`,
    );

    const { maxBatchSize } = await saveConfig({ agentDir, change: { ...full, maxConcurrency: 2 } });

    expect(maxBatchSize).toBe(3);
    expect(readFileSync(file, "utf8").replace(/\s/g, "")).toBe(
      `{${numbers},"maxBatchSize":3.0,"board":{${numbers},"mode":"full"},"maxConcurrency":2}`,
    );
  });

  it("changes nothing if the file has become invalid since it was loaded", async () => {
    const { agentDir, file } = await homeWith({ maxConcurrency: 0 });

    await expect(saveConfig({ agentDir, change: { maxConcurrency: 2 } })).rejects.toThrow(/maxConcurrency/);

    expect(readFileSync(file, "utf8")).toBe('{"maxConcurrency":0}');
  });

  it.skipIf(windows)("does not wait for a pipe in place of the file", async () => {
    const { agentDir, file } = await homeWith({});
    await rm(file);
    await run("mkfifo", [file]);

    await expect(saveConfig({ agentDir, change: full })).rejects.toThrow(/settings\.json is not a regular file/);
  });
});

describe("the settings panel", () => {
  interface PanelOptions {
    height?: number;
    width?: number;
    bindings?: KeybindingsConfig;
  }

  function openPanel(agentDir: string, { height = 30, width = 100, bindings = {} }: PanelOptions = {}) {
    const saved: SubagentConfig[] = [];
    const onClose = vi.fn();
    const panel = openSettings({
      agentDir,
      height: () => height,
      theme: NO_COLORS,
      keybindings: new KeybindingsManager(TUI_KEYBINDINGS, bindings),
      onSaved: async (config) => void saved.push(config),
      onChange: () => undefined,
      onClose,
    });
    const rows = () => plain(panel.render(width)).split("\n");
    return {
      saved,
      onClose,
      rows,
      screen: () => rows().join("\n"),
      press: (...keys: string[]) => keys.forEach((key) => panel.handleInput(key)),
      loaded: () => vi.waitFor(() => expect(rows().join("\n")).toContain("❯"), patient),
    };
  }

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

  it("shows why a change could not be saved, and the value that still applies", async () => {
    const { agentDir, file } = await homeWith({ maxConcurrency: 2 });
    const { press, screen, saved, loaded } = openPanel(agentDir);
    await loaded();
    await writeFileIn(agentDir, "taskcrew/settings.json", "{");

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
    await writeFileIn(agentDir, "taskcrew/settings.json", '{"history":{"enabled":true}}');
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
    press("q");
    expect(onClose).toHaveBeenCalledOnce();
    expect(existsSync(settingsOf(agentDir))).toBe(false);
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
