import { readFile } from "node:fs/promises";
import { fauxToolCall } from "@earendil-works/pi-ai";
import { KeybindingsManager, TUI_KEYBINDINGS, visibleWidth } from "@earendil-works/pi-tui";
import { expect, it, vi } from "vitest";
import { openSettings } from "../src/settings.js";
import { ENTER } from "./support/activity.js";
import { completed, holdRuns, waitForStartedTasks, type HeldRun } from "./support/delegation.js";
import { scout, waitForSettingsFeedback } from "./support/display.js";
import { KEYS, plain, scoutHome } from "./support/inspection.js";
import { styleOf, terminalLayouts } from "./support/layout.js";
import { suiteTimeout } from "./support/ownership.js";
import { patient } from "./support/readiness.js";
import { settingsHome, waitForSettingsSelection, writeSettings } from "./support/settings.js";
import { expectReceipt, selectSetting, shellSession } from "./support/shell-session.js";
import { within, type Track } from "./support/task-lifecycle.js";
import { withPendingWork } from "./support/temp-dir.js";

vi.mock("../src/runner.js");

const label = "Crew member execution";
const help =
  "Choose how new crew members start, regardless of the agent’s request. You can still move foreground tasks to the background.";
const valueRow = (value: string) => new RegExp(`${label} +${value}\\b`);
const backgroundChoice = /^ +(?:[›❯] )? *Background(?: +✓)? *$/m;
const foregroundChoice = /^ +(?:[›❯] )? *Foreground(?: +✓)? *$/m;

it.each(terminalLayouts)(
  "shows an inline execution picker with save and cancel at $width columns in $palette",
  async ({ width, palette, theme }) => {
    const { agentDir, file } = await settingsHome({ maxBatchSize: 8 });
    const before = await readFile(file, "utf8");
    const onSaved = vi.fn(async () => {});
    const onClose = vi.fn();
    const panel = openSettings({
      agentDir,
      height: () => 44,
      width: () => width,
      theme,
      keybindings: new KeybindingsManager(TUI_KEYBINDINGS, {}),
      onSaved,
      unavailableReason: () => undefined,
      onChange: () => undefined,
      onClose,
      onLateRefusal: () => undefined,
    });
    const view = { screen: () => plain(panel.render(width)), press: (key: string) => panel.handleInput(key) };
    await waitForSettingsSelection(view);

    expect(view.screen()).toMatch(
      /\bExecution\b[^\n]*\n[^\n]*Max concurrent crew members[^\n]*\n[^\n]*Max batch size[^\n]*\n[^\n]*Crew member execution +Background\b/i,
    );
    await selectSetting(view, label);
    expect(view.screen().replace(/\s+/g, " ")).toContain(help);
    view.press(ENTER);
    const opened = view.screen();
    const rows = opened.split("\n");
    const execution = rows.findIndex((row) => valueRow("Background").test(row));
    expect(rows.slice(execution + 1, execution + 4)).toEqual([
      expect.stringMatching(/^ +[›❯] +Background +✓ *$/),
      expect.stringMatching(/^ +Foreground *$/),
      expect.stringMatching(/^ +Managed commands\b/),
    ]);
    expect(opened.replace(/\s+/g, " ")).toContain(help);
    expect(opened).toMatch(/(?:↑|Up).*?(?:↓|Down).*?Enter Choose.*?Esc\S* Cancel/);
    const rendered = panel.render(width);
    expect(rendered.every((row) => visibleWidth(row) <= width)).toBe(true);
    if (palette === "color") expect(styleOf("✓", rendered.join("\n"))?.background).toBeDefined();

    view.press(KEYS.down);
    expect(view.screen()).toMatch(/^ +[›❯] +Foreground *$/m);
    expect(view.screen()).toMatch(/^ +Background +✓ *$/m);
    view.press(KEYS.up);
    expect(view.screen()).toMatch(/^ +[›❯] +Background +✓ *$/m);
    view.press(KEYS.down);
    view.press(KEYS.escape);
    expect(view.screen()).toMatch(valueRow("Background"));
    expect(view.screen()).not.toMatch(foregroundChoice);
    expect(onClose).not.toHaveBeenCalled();
    expect(onSaved).not.toHaveBeenCalled();
    expect(await readFile(file, "utf8")).toBe(before);

    view.press(ENTER);
    view.press(KEYS.down);
    view.press(ENTER);
    await vi.waitFor(
      () => expect(onSaved).toHaveBeenCalledWith(expect.objectContaining({ subagentExecution: "foreground" })),
      patient,
    );
    expect(view.screen()).toMatch(valueRow("Foreground"));
    expect(view.screen()).not.toMatch(backgroundChoice);
    view.press(ENTER);
    expect(view.screen()).toMatch(/^ +[›❯] +Foreground +✓ *$/m);
    expect(view.screen()).toMatch(/^ +Background *$/m);
  },
);

type ShellPi = Awaited<ReturnType<typeof shellSession>>;

async function checkNewCall(pi: ShellPi, track: Track, runs: HeldRun[], number: number, background: boolean) {
  const id = `review-${number}`;
  const turn = track(pi.prompt(fauxToolCall("subagent", { ...scout(id), background: !background }, { id })), pi.close);
  await waitForStartedTasks(runs, number);
  const run = runs.at(-1)!;
  run.options.onStart?.();
  expect(pi.lifecycle.inspect(number)).toMatchObject({
    mode: background ? "background" : "foreground",
    status: "running",
  });
  if (background) {
    await within(turn, "the parent reply before the new crew member finishes");
    expectReceipt(await pi.result(id), number);
    expect(run.finished).toBe(false);
  } else {
    expect(pi.results.some(({ toolCallId }) => toolCallId === id)).toBe(false);
    run.finish(completed("New review finished."));
    await within(turn, "the parent reply after the new crew member finishes");
    expect(await pi.result(id)).toMatchObject({ isError: false, text: "New review finished." });
  }
}

it.each([
  { previous: "background", next: "foreground", choice: "Foreground", arrow: KEYS.down },
  { previous: "foreground", next: "background", choice: "Background", arrow: KEYS.up },
] as const)(
  "applies a change from $previous to $next only to new calls and remembers it after restarting Pi",
  suiteTimeout,
  async ({ previous, next, choice, arrow }) => {
    const home = await scoutHome();
    const file = await writeSettings(home.agentDir, { subagentExecution: previous });
    const pi = await shellSession(home);
    const runs = holdRuns();
    const wasBackground = previous === "background";
    const isBackground = next === "background";
    await withPendingWork(async (track) => {
      const existing = fauxToolCall(
        "subagent",
        { ...scout("Existing review"), background: wasBackground },
        { id: "existing" },
      );
      const turn = track(pi.prompt(existing), pi.close);
      await waitForStartedTasks(runs, 1);
      const original = runs[0]!;
      original.options.onStart?.();
      if (wasBackground) {
        await within(turn, "the existing review's acknowledgement");
        expectReceipt(await pi.result("existing"), 1);
      }

      const settings = track(pi.session.prompt("/taskcrew settings"), pi.close);
      await waitForSettingsSelection(pi);
      await selectSetting(pi, label);
      pi.press(ENTER);
      await vi.waitFor(() => expect(pi.screen()).toMatch(foregroundChoice), patient);
      pi.press(arrow);
      await vi.waitFor(() => expect(pi.screen()).toMatch(new RegExp(`^ +[›❯] +${choice} *$`, "m")), patient);
      pi.press(ENTER);
      await waitForSettingsFeedback(pi, "✓ Saved", valueRow(choice));
      expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject({ subagentExecution: next });
      pi.press(KEYS.escape);
      await within(settings, "closing TaskCrew settings");

      expect(pi.lifecycle.inspect(1)).toMatchObject({ mode: previous, status: "running" });
      expect(runs).toEqual([original]);
      expect(original.finished).toBe(false);
      expect(original.options.signal?.aborted).toBe(false);
      if (!wasBackground) {
        expect(pi.results).toHaveLength(0);
        original.finish(completed("Existing review finished."));
        await within(turn, "the existing foreground review's final reply");
        expect(await pi.result("existing")).toMatchObject({ isError: false, text: "Existing review finished." });
      }
      await checkNewCall(pi, track, runs, 2, isBackground);
      if (wasBackground) expect(pi.lifecycle.inspect(1)).toMatchObject({ mode: "background", status: "running" });
    });

    const restarted = await shellSession(home);
    await withPendingWork((track) => checkNewCall(restarted, track, holdRuns(), 1, isBackground));
  },
);
