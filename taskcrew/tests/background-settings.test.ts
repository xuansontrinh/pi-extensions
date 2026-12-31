import { readFile } from "node:fs/promises";
import { fauxToolCall } from "@earendil-works/pi-ai";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import { expect, it, onTestFinished, vi } from "vitest";
import * as config from "../src/config.js";
import { ENTER } from "./support/activity.js";
import { completed, holdRuns, waitForStartedTasks } from "./support/delegation.js";
import { openPi, scout, waitForSettingsFeedback, type Pi } from "./support/display.js";
import { settingsOf } from "./support/history.js";
import { KEYS, scoutHome } from "./support/inspection.js";
import { suiteTimeout } from "./support/ownership.js";
import { patient } from "./support/readiness.js";
import { waitForSettingsSelection, writeSettings } from "./support/settings.js";
import {
  chooseSetting,
  confirmManagedCommands,
  expectManagedHidden,
  managedTools,
  modelRequest,
  selectSetting,
  shellSession,
} from "./support/shell-session.js";
import { within } from "./support/task-lifecycle.js";
import { withPendingWork, writeFileIn } from "./support/temp-dir.js";

vi.mock("../src/runner.js");

const managed = "Managed commands";
const delay = "Auto-background commands";
const shortcut = "Background shortcut";
type ShellPi = Awaited<ReturnType<typeof shellSession>>;

async function withPanel(
  home: Awaited<ReturnType<typeof scoutHome>>,
  use: (pi: ShellPi, panel: Promise<void>) => Promise<void>,
  options?: Parameters<typeof shellSession>[1],
) {
  const pi = await shellSession(home, options);
  pi.resize({ columns: 110, rows: 35 });
  await withPendingWork(async (track) => {
    const panel = track(pi.session.prompt("/taskcrew settings"), pi.close);
    await vi.waitFor(() => expect(pi.screen()).toMatch(/TASKCREW +Settings\b/), patient);
    await use(pi, panel);
  });
}

it(
  "shows the command defaults, the default shortcut, and the saved crew concurrency without renaming its key",
  suiteTimeout,
  async () => {
    const home = await scoutHome();
    await writeSettings(home.agentDir, { maxConcurrency: 2, maxBatchSize: 7, board: { mode: "full" } });
    await withPanel(home, async (pi) => {
      expect(pi.screen()).toMatch(/Max concurrent crew members +2\b/);
      expect(pi.screen()).toMatch(/Max batch size +7\b/);
      expect(pi.screen()).toMatch(/Board mode +Full\b/);
      expect(pi.screen()).toMatch(/Managed commands +Off\b/);
      expect(pi.screen()).toMatch(/Auto-background commands +Off\b/);
      expect(pi.screen()).toMatch(/Background shortcut +Alt\+(?:↓|Down)/);
      await expect(config.readConfig(home)).resolves.toMatchObject({
        maxConcurrency: 2,
        commands: { enabled: false, autoBackgroundSeconds: "off" },
      });
    });
  },
);

const question = "Enable managed commands?";

function expectConfirmation(screen: string, selected: "Cancel" | "Enable" = "Cancel") {
  const shown = screen.replace(/\s+/g, " ");
  expect(shown).toContain(question);
  expect(shown).toContain(
    "In compatible sessions, TaskCrew can run local commands without asking you to approve each one.",
  );
  expect(shown).toContain("Rules that protect only Pi’s Bash tool may not apply.");
  expect(screen).toMatch(new RegExp(`^ *[›❯] +${selected}\\b`, "m"));
  expect(screen).toMatch(selected === "Cancel" ? /^ +Enable\b/m : /^ +Cancel\b/m);
}

async function resizePanel(pi: Pick<Pi, "written" | "resize">, columns: number, rows: number) {
  const offset = pi.written().length;
  pi.resize({ columns, rows });
  await vi.waitFor(() => expect(pi.written().length).toBeGreaterThan(offset), patient);
}

it.each([
  ["regular", 60, "/taskcrew settings", "Escape"],
  ["regular", 110, "/taskcrew", "Enable"],
  ["fullscreen", 60, "/taskcrew", "Cancel"],
  ["fullscreen", 110, "/taskcrew settings", "Enable"],
] as const)(
  "keeps opt-in visible above widgets in %s at %i columns via %s: %s",
  suiteTimeout,
  async (tuiMode, columns, entry, decision) => {
    let tui: TUI;
    let statusRows = 1;
    const widgets: ExtensionFactory = (api) => {
      api.on("session_start", (_event, ctx) => {
        ctx.ui.setWidget("above", (terminal) => {
          tui = terminal;
          return { render: () => Array<string>(statusRows).fill("Project status"), invalidate() {} };
        });
        ctx.ui.setWidget("below", ["Review status"], { placement: "belowEditor" });
      });
    };
    const home = await scoutHome();
    const size = { columns, rows: 40 };
    const pi = await openPi(home, { size, tuiMode, extensions: [widgets] });
    await withPendingWork(async (track) => {
      const panel = track(pi.runtime.session.prompt(entry), pi.close);
      if (entry === "/taskcrew") {
        await vi.waitFor(() => expect(pi.screen()).toContain("S Settings"), patient);
        pi.press("s");
      }
      await waitForSettingsSelection(pi);
      await chooseSetting(pi, managed, "On");
      await vi.waitFor(() => expect(pi.screen()).toContain(question), patient);
      statusRows = 8;
      await resizePanel(pi, columns, 16);
      expectConfirmation(pi.screen());
      expect(tui.hasOverlay()).toBe(true);
      await confirmManagedCommands(pi, decision);
      statusRows = 1;
      pi.resize(size);
      const enabled = decision === "Enable";
      await vi.waitFor(
        () => expect(pi.screen()).toMatch(new RegExp(`❯ +Managed commands +${enabled ? "On" : "Off"}\\b`)),
        patient,
      );
      expect((await config.readConfig(home)).commands.enabled).toBe(enabled);
      pi.press(KEYS.escape);
      if (entry === "/taskcrew") {
        await vi.waitFor(() => expect(pi.screen()).toContain("S Settings"), patient);
        pi.press(KEYS.escape);
      }
      await within(panel, "returning to chat");
      await vi.waitFor(() => {
        expect(pi.screen()).toContain("Project status");
        expect(pi.screen()).toContain("Review status");
        expect(tui.hasOverlay()).toBe(false);
      }, patient);
    });
  },
);

it.each(["regular", "fullscreen"] as const)(
  "does not accept Enable in %s mode after a resize leaves no room for both warnings",
  suiteTimeout,
  async (tuiMode) => {
    const home = await scoutHome();
    const pi = await openPi(home, { tuiMode });
    const selected = pi.runtime.session.getActiveToolNames();
    await withPendingWork(async (track) => {
      track(pi.runtime.session.prompt("/taskcrew settings"), pi.close);
      await waitForSettingsSelection(pi);
      await chooseSetting(pi, managed, "On");
      pi.press(KEYS.down);
      await vi.waitFor(() => expectConfirmation(pi.screen(), "Enable"), patient);
      await resizePanel(pi, 60, 3);
      pi.press(ENTER);
      await resizePanel(pi, 110, 35);
      if (pi.screen().includes(question)) pi.press(KEYS.escape);
      await waitForSettingsSelection(pi);
      expect(pi.screen()).toMatch(/Managed commands +Off\b/);
      expect(pi.runtime.session.getActiveToolNames()).toEqual(selected);
    });
    expect((await config.readConfig(home)).commands.enabled).toBe(false);
  },
);

it(
  "asks for Cancel-first consent on every Off to On transition and only saves Enable without changing the delay",
  suiteTimeout,
  async () => {
    const home = await scoutHome();
    const file = await writeSettings(home.agentDir, {
      maxConcurrency: 3,
      commands: { enabled: false, autoBackgroundSeconds: 120 },
    });
    const saved = async () => JSON.parse(await readFile(file, "utf8"));
    await withPanel(home, async (pi, panel) => {
      const selected = pi.session.getActiveToolNames();
      for (const decision of ["Cancel", "Escape", "Enable"] as const) {
        expect(pi.screen()).toMatch(/Auto-background commands +2 minutes?[^\n]*Inactive/i);
        await chooseSetting(pi, managed, "On");
        await vi.waitFor(() => expect(pi.screen()).toContain(question), patient);
        expectConfirmation(pi.screen());
        expect((await saved()).commands.enabled).toBe(false);
        expect(pi.session.getActiveToolNames()).toEqual(selected);
        await confirmManagedCommands(pi, decision);
        await vi.waitFor(async () => {
          const enabled = decision === "Enable";
          expect(await saved()).toMatchObject({ maxConcurrency: 3, commands: { enabled, autoBackgroundSeconds: 120 } });
          expect(pi.screen()).toMatch(new RegExp(`Managed commands +${enabled ? "On" : "Off"}\\b`));
        }, patient);
        expect.soft(pi.session.getActiveToolNames()).toEqual(selected);
      }
      await chooseSetting(pi, managed, "Off");
      await vi.waitFor(async () => expect((await saved()).commands.enabled).toBe(false), patient);
      await chooseSetting(pi, managed, "On");
      await confirmManagedCommands(pi, "Cancel");
      expect((await saved()).commands).toEqual({ enabled: false, autoBackgroundSeconds: 120 });
      pi.press(KEYS.escape);
      await within(panel, "closing settings after cancelled opt-in");
      expectManagedHidden(await modelRequest(pi));
    });
  },
);

it("does not enable either tool when saving confirmed opt-in fails", suiteTimeout, async () => {
  const home = await scoutHome();
  const file = await writeSettings(home.agentDir, { commands: { enabled: false, autoBackgroundSeconds: 30 } });
  const before = await readFile(file, "utf8");
  const save = vi.spyOn(config, "saveConfig").mockRejectedValueOnce(new Error("Disk is full"));
  onTestFinished(() => void save.mockRestore());
  await withPanel(home, async (pi, panel) => {
    const selected = pi.session.getActiveToolNames();
    await chooseSetting(pi, managed, "On");
    await confirmManagedCommands(pi, "Enable");
    await vi.waitFor(() => expect(pi.screen()).toMatch(/disk is full|could not save|nothing was saved/i), patient);
    expect(pi.screen()).toMatch(/Managed commands +Off\b/);
    expect(pi.session.getActiveToolNames()).toEqual(selected);
    expect(await readFile(file, "utf8")).toBe(before);
    pi.press(KEYS.escape);
    await within(panel, "closing settings after failed opt-in");
    expectManagedHidden(await modelRequest(pi));
    expect((await pi.command("taskcrew_command", { command: "printf denied" }, "failed-save")).isError).toBe(true);
    expect(pi.lifecycle.inspect(1)).toBeUndefined();
  });
});

it(
  "saves confirmed On in a read-only session, explains why it is unavailable and restores it in a compatible terminal",
  suiteTimeout,
  async () => {
    const home = await scoutHome();
    await writeSettings(home.agentDir, { commands: { enabled: false, autoBackgroundSeconds: 120 } });
    await withPanel(
      home,
      async (pi, panel) => {
        await chooseSetting(pi, managed, "On");
        await confirmManagedCommands(pi, "Enable");
        await vi.waitFor(() => expect(pi.screen()).toMatch(/Managed commands +On · Unavailable/), patient);
        expect(pi.screen()).toMatch(
          /Bash[^\n]*(?:inactive|disabled|not active|not available)|(?:verify|disabled|inactive)[^\n]*Bash/i,
        );
        expect(pi.screen()).toMatch(/Auto-background commands +2 minutes?[^\n]*Inactive/i);
        await selectSetting(pi, delay);
        pi.press(ENTER);
        await vi.waitFor(
          () =>
            expect(pi.screen()).toMatch(
              /delay[^\n]*inactive|Bash[^\n]*(?:inactive|disabled|not active|not available)|(?:verify|disabled|inactive)[^\n]*Bash/i,
            ),
          patient,
        );
        expect(pi.screen()).not.toMatch(/^ +[›❯] +(Off|30 seconds|1 minute|2 minutes|5 minutes|Custom)/m);
        expect(pi.session.getActiveToolNames()).toEqual(["read"]);
        pi.press(KEYS.escape);
        await within(panel, "closing settings in the read-only session");
        const request = await modelRequest(pi);
        expect(request.tools).toEqual(["read"]);
        expectManagedHidden(request);
        await expect(config.readConfig(home)).resolves.toMatchObject({
          commands: { enabled: true, autoBackgroundSeconds: 120 },
        });
      },
      { tools: ["read"] },
    );
    const compatible = await shellSession(home);
    expect((await modelRequest(compatible)).tools).toEqual(expect.arrayContaining(managedTools));
  },
);

it.each([
  ["30 seconds", 30],
  ["1 minute", 60],
  ["2 minutes", 120],
  ["5 minutes", 300],
  ["Off", "off"],
] as const)("persists the %s auto-background choice as %s", suiteTimeout, async (value, saved) => {
  const home = await scoutHome();
  await writeSettings(home.agentDir, { commands: { enabled: true, autoBackgroundSeconds: 17 } });
  await withPanel(home, async (pi) => {
    await chooseSetting(pi, delay, value);

    await vi.waitFor(async () => {
      expect((await config.readConfig(home)).commands).toEqual({ enabled: true, autoBackgroundSeconds: saved });
      expect(JSON.parse(await readFile(settingsOf(home.agentDir), "utf8"))).toMatchObject({
        commands: { enabled: true, autoBackgroundSeconds: saved },
      });
    }, patient);
  });
});

it(
  "accepts only positive whole seconds for a custom delay and leaves the saved value intact on invalid input",
  suiteTimeout,
  async () => {
    const home = await scoutHome();
    const file = await writeSettings(home.agentDir, { commands: { enabled: true, autoBackgroundSeconds: "off" } });
    const before = await readFile(file, "utf8");
    await withPanel(home, async (pi) => {
      await chooseSetting(pi, delay, "Custom(?:…|\\.\\.\\.)?");
      await waitForSettingsFeedback(pi, /\bSeconds\b/i);
      for (const value of ["0", "-1", "1.5", "17"]) {
        for (let press = 0; press < 8; press++) pi.press("\x7f");
        for (const key of value) pi.press(key);
        pi.press(ENTER);
        if (value !== "17") {
          await waitForSettingsFeedback(
            pi,
            /^ *[✗!][^\n]*positive (?:whole|integer)|positive (?:whole|integer)[^\n]*nothing (?:changed|was saved)/im,
          );
          expect(await readFile(file, "utf8")).toBe(before);
        }
      }
      await waitForSettingsFeedback(pi, "✓ Saved", /Auto-background commands +17 seconds\b/);
      expect((await config.readConfig(home)).commands.autoBackgroundSeconds).toBe(17);
    });
  },
);

it.each([
  ["default", "Ctrl\\+Alt\\+B"],
  ["ctrl+alt+b", "Off"],
  ["off", "Alt\\+(?:↓|Down)"],
] as const)("persists the selected shortcut after restart (from %s)", suiteTimeout, async (previous, value) => {
  const home = await scoutHome();
  if (previous !== "default") await writeSettings(home.agentDir, { backgroundShortcut: previous });
  const row = new RegExp(`${shortcut} +${value}(?:\\s|$)`);
  await withPanel(home, async (pi) => {
    await chooseSetting(pi, shortcut, value);
    await waitForSettingsFeedback(pi, "✓ Saved", row);
  });
  await withPanel(home, async (pi) => {
    expect(pi.screen()).toMatch(row);
  });
});

it(
  "leaves a conflicting Pi editor binding intact instead of moving a foreground task with Alt+Down",
  suiteTimeout,
  async () => {
    const home = await scoutHome();
    await writeSettings(home.agentDir, { backgroundShortcut: "alt+down", subagentExecution: "foreground" });
    await writeFileIn(
      home.agentDir,
      "keybindings.json",
      JSON.stringify({ "tui.editor.deleteCharBackward": ["backspace", "alt+down"] }),
    );
    const pi = await shellSession(home);
    const runs = holdRuns();
    await withPendingWork(async (track) => {
      const turn = track(pi.prompt(fauxToolCall("subagent", scout("Check the cart"))), () => pi.session.abort());
      await waitForStartedTasks(runs, 1);
      runs[0]!.options.onStart?.();
      for (const key of "Draft cart edits") pi.press(key);
      await vi.waitFor(() => expect(pi.screen()).toMatch(/^Draft cart edits$/m));
      pi.press(KEYS.altDown);
      await vi.waitFor(() => expect(pi.screen()).toMatch(/^Draft cart edit$/m));
      expect(pi.screen()).not.toMatch(/Moved to background/i);
      expect(pi.lifecycle.inspect(1)).toMatchObject({ status: "running", mode: "foreground" });
      runs[0]!.finish(completed("Cart checked."));
      await within(turn, "the parent reply after the check");
    });
  },
);
