import { existsSync, readFileSync, readlinkSync } from "node:fs";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { ENTER } from "./support/activity.js";
import { delegationHome, failed, startedTasks, waitForStartedTasks } from "./support/delegation.js";
import {
  LARGE,
  openPi,
  openSavedPi,
  scout,
  SMALL,
  tasks,
  waitForSettingsFeedback,
  type Pi,
} from "./support/display.js";
import { numbersIn, openList, press } from "./support/history-view.js";
import { DAY_MS, ownDirOf, recordOf, settingsOf, writtenSession } from "./support/history.js";
import { KEYS, patient, scoutHome } from "./support/inspection.js";
import { isRule, styleOf } from "./support/layout.js";
import { jsonl } from "./support/pi-events.js";
import { rowsIn, selectedIn, SETTINGS_ROW, waitForSettingsSelection } from "./support/settings.js";
import { makeTempDir, writeFileIn } from "./support/temp-dir.js";

vi.mock("../src/runner.js");
// Pi writes no bold text if there is no color terminal when it loads.
vi.hoisted(() => vi.stubEnv("FORCE_COLOR", "3"));

const slow = { timeout: 40_000 };
const BACKSPACE = "\x7f";

const DEFAULTS = {
  "Board mode": "Compact",
  "Visible tasks": "Auto",
  "Show first": "Active and failed first",
  "Max concurrent crew members": "4",
  "Max batch size": "8",
  "Crew member execution": "Background ▾",
  "Managed commands": "Off ▾",
  "Auto-background commands": "Off · Inactive",
  "Background shortcut": "Alt+↓ ▾",
  "Save child sessions": "Off",
  "Retention (days)": "14",
};
type Label = keyof typeof DEFAULTS;
const LABELS = Object.keys(DEFAULTS) as Label[];

const valuesIn = (pi: Pi) => Object.fromEntries(rowsIn(pi).map(({ label, value }) => [label, value]));

async function openSettings(pi: Pi) {
  pi.command("/taskcrew settings");
  await waitForSettingsSelection(pi);
}

async function select(pi: Pi, label: Label) {
  const steps = LABELS.indexOf(label) - LABELS.indexOf(selectedIn(pi)[0] as Label);
  await press(pi, ...Array<string>(Math.abs(steps)).fill(steps < 0 ? KEYS.up : KEYS.down));
  expect(selectedIn(pi)).toEqual([label]);
}

/** Goes on to the next choice of the setting, or opens its field. */
async function enter(pi: Pi, label: Label) {
  await select(pi, label);
  await press(pi, ENTER);
}

/** Replaces what is in the open field. */
const type = (pi: Pi, text: string) => press(pi, ...Array<string>(5).fill(BACKSPACE), ...text);

const expectShown = (pi: Pi, values: Partial<Record<Label, string>>) =>
  vi.waitFor(() => expect(valuesIn(pi)).toMatchObject(values), patient);

/** A change is confirmed only once it applies, and the next change starts without the confirmation. */
const expectApplied = (pi: Pi) => waitForSettingsFeedback(pi, "✓ Saved");

async function setNumber(pi: Pi, label: Label, value: number) {
  await enter(pi, label);
  await type(pi, `${value}`);
  await press(pi, ENTER);
  await expectApplied(pi);
  await expectShown(pi, { [label]: `${value}` });
}

const settingsText = () => readFileSync(settingsOf(getAgentDir()), "utf8");
const writeSettings = (content: string) => writeFileIn(getAgentDir(), "taskcrew/settings.json", content);
const expectSaved = (values: object) =>
  vi.waitFor(() => expect(JSON.parse(settingsText())).toMatchObject(values), patient);

async function openPiWith(settings: object) {
  const home = await scoutHome();
  await writeSettings(JSON.stringify(settings));
  return openPi(home);
}

describe("the settings", slow, () => {
  it("open with /taskcrew settings before any task has run, with the defaults, and Escape leads to the parent", async () => {
    const pi = await openPi(await scoutHome());

    await openSettings(pi);

    expect(valuesIn(pi)).toEqual(DEFAULTS);
    expect(await press(pi, KEYS.escape, ..."Next question")).toContain("Next question");
    expect(rowsIn(pi)).toEqual([]);
    expect(existsSync(settingsOf(getAgentDir()))).toBe(false);
  });

  it("open with S from the task list, and Escape leads back to it", async () => {
    const pi = await openPi(await scoutHome());
    await pi.delegate(tasks.slice(0, 2).map(scout));
    expect(await openList(pi)).toMatch(/\bS Settings\b/);

    await press(pi, "s");
    expect(valuesIn(pi)).toEqual(DEFAULTS);
    const list = await press(pi, KEYS.escape);

    expect(rowsIn(pi)).toEqual([]);
    expect(list).toMatch(/\bCurrent run · 2\b/);
    expect(numbersIn(list)).toEqual(["#2", "#1"]);
  });

  it.each<[Label, [shown: string, saved: object][]]>([
    [
      "Board mode",
      [
        ["Full", { board: { mode: "full" } }],
        ["Compact", { board: { mode: "compact" } }],
      ],
    ],
    [
      "Visible tasks",
      [
        ...[3, 5, 8, 10].map((maxTasks): [string, object] => [`${maxTasks}`, { board: { maxTasks } }]),
        ["Auto", { board: { maxTasks: "auto" } }],
      ],
    ],
    [
      "Show first",
      [
        ["Newest first", { board: { order: "newest" } }],
        ["Active and failed first", { board: { order: "active" } }],
      ],
    ],
    [
      "Save child sessions",
      [
        ["On", { history: { enabled: true } }],
        ["Off", { history: { enabled: false } }],
      ],
    ],
  ])("go through the choices for '%s' with Enter, and save each one at once", async (label, choices) => {
    const pi = await openPi(await scoutHome());
    await openSettings(pi);

    for (const [shown, saved] of choices) {
      await enter(pi, label);
      await expectShown(pi, { ...DEFAULTS, [label]: shown });
      await expectSaved(saved);
    }
  });

  const numbers: [Label, (value: number) => object][] = [
    ["Max concurrent crew members", (maxConcurrency) => ({ maxConcurrency })],
    ["Max batch size", (maxBatchSize) => ({ maxBatchSize })],
    ["Retention (days)", (retentionDays) => ({ history: { retentionDays } })],
  ];
  it.each(numbers)("save a new number for '%s' with Enter, but not with Escape", async (label, saved) => {
    const pi = await openPiWith(saved(6));
    await openSettings(pi);
    const before = settingsText();

    await enter(pi, label);
    await type(pi, "12");
    await press(pi, KEYS.escape);
    await expectShown(pi, { ...DEFAULTS, [label]: "6" });
    expect(settingsText()).toBe(before);

    await setNumber(pi, label, 12);
    await expectSaved(saved(12));
  });

  it.each(numbers)("refuse an invalid number for '%s' and keep its field open", async (label, saved) => {
    const pi = await openPiWith(saved(6));
    await openSettings(pi);
    const before = settingsText();
    await enter(pi, label);

    for (const invalid of ["0", "-1", "1.5", "two", ""]) {
      await type(pi, invalid);
      expect(await press(pi, ENTER), `after ${JSON.stringify(invalid)}`).toMatch(/✗ .*\bpositive\b/i);
      expect(settingsText()).toBe(before);
    }

    await type(pi, "7");
    await press(pi, ENTER);
    await expectSaved(saved(7));
  });

  it("keep the selected one in sight in a small terminal, without clearing the scrollback", async () => {
    const pi = await openPi(await scoutHome(), { size: SMALL });
    pi.hideSpinner();
    await pi.note(...Array.from({ length: 20 }, (_, index) => `Earlier line ${index}`));
    await openSettings(pi);

    const selected = [selectedIn(pi)];
    for (const label of LABELS.slice(0, -1)) {
      expect(pi.screen()).toMatch(/\bEsc\S* Back$/m);
      if (label !== "Auto-background commands") expect(pi.screen()).toMatch(/\bEnter (?:Change|Edit)\b/m);
      await press(pi, KEYS.down);
      selected.push(selectedIn(pi));
    }
    await press(pi, KEYS.escape);

    expect(selected).toEqual(LABELS.map((label) => [label]));
    expect(pi.scrollbackClears()).toBe(0);
  });
});

describe("the layout of the settings", slow, () => {
  const HELP: Record<Label, string> = {
    "Board mode": "Compact shows running, queued and failed tasks. Full includes completed and cancelled tasks.",
    "Visible tasks": "Auto fits the terminal height. Choose Auto, 3, 5, 8 or 10 rows. Counts include all tasks.",
    "Show first": "Choose which tasks stay visible when the board fills up. The task list always shows newest first.",
    "Max concurrent crew members":
      "Only crew members use these slots. Raising this limit starts queued work. Lowering it never stops running tasks.",
    "Max batch size": "Maximum crew members in a single request. Larger batches are rejected before any task starts.",
    "Crew member execution":
      "Choose how new crew members start, regardless of the agent’s request. You can still move foreground tasks to the background.",
    "Managed commands":
      "Off by default. Enable once to run local commands without a TaskCrew prompt each time. Switching Off does not stop running tasks.",
    "Auto-background commands": "Enable Managed commands to change this delay. Your saved value is preserved.",
    "Background shortcut":
      "Move eligible foreground tasks without restarting them. The task list also works without a shortcut.",
    "Save child sessions":
      "Save new child sessions locally for later inspection. Files may contain private tool inputs and results.",
    "Retention (days)": "At startup, remove expired inactive sessions. Turning off saving does not turn off cleanup.",
  };
  const EDIT_HELP = "Enter a positive whole number. Esc keeps the previous value.";
  const EDIT_ERROR = "✗ Enter a positive whole number. Nothing was saved.";
  const SECTIONS = ["LIVE BOARD", "EXECUTION", "HISTORY"];
  const HEADER = /^TASKCREW +Settings +~[\\/]\.pi[\\/]agent[\\/]taskcrew[\\/]settings\.json$/;
  const SAVED_HEADER = /^TASKCREW +Settings +✓ Saved +~[\\/].*settings\.json$/;
  const HINTS = /^↑ Up +↓ Down +Enter Change +Esc(?:\/Ctrl\+C)? Back$/;
  const EDIT_HINTS = /^Enter Save +Esc(?:\/Ctrl\+C)? Cancel$/;

  /** Opens the settings of a user who has Pi's directory where it is by default. */
  async function openAtHome(size = LARGE) {
    const { cwd } = await delegationHome();
    const user = await makeTempDir();
    const agentDir = join(user, ".pi", "agent");
    const env = { HOME: user, USERPROFILE: user, PI_CODING_AGENT_DIR: agentDir };
    Object.entries(env).forEach(([name, value]) => vi.stubEnv(name, value));
    const pi = await openPi({ cwd, agentDir }, { size });
    pi.theme("dark");
    await openSettings(pi);
    return pi;
  }

  function panelIn(pi: Pi) {
    const rows = pi.screen().split("\n");
    const start = rows.findIndex((row) => /^TASKCREW +Settings\b/.test(row));
    return rows.slice(start, rows.findLastIndex((row) => /\bEsc\S* (?:Back|Cancel)$/.test(row)) + 1);
  }

  /** The text between the last setting and the key hints, which can wrap. */
  function helpIn(pi: Pi) {
    const rows = panelIn(pi);
    const help = rows.slice(rows.findLastIndex((row) => SETTINGS_ROW.test(row)) + 1, rows.findLastIndex(isRule));
    return help.join(" ").replace(/ +/g, " ").trim();
  }

  const styleIn = (pi: Pi, text: string) => styleOf(text, pi.written());

  /** The style of the last column in the row of the text. Pi ends each row by closing any link. */
  function styleAtRightEdge(pi: Pi, text: string) {
    const written = pi.written();
    return styleOf(" ", written.slice(0, written.indexOf("\x1b]8;;\x07", written.lastIndexOf(text))));
  }

  it("has three sections below the name and the file, then the help and the key hints", async () => {
    const panel = panelIn(await openAtHome());

    const rows = panel.filter((row) => row !== "");
    expect(rows).toEqual([
      expect.stringMatching(HEADER),
      expect.stringMatching(/^─+$/),
      expect.stringMatching(/^LIVE BOARD ─+$/),
      expect.stringMatching(/^❯ +Board mode +Compact$/),
      expect.stringMatching(/^ +Visible tasks +Auto$/),
      expect.stringMatching(/^ +Show first +Active and failed first$/),
      expect.stringMatching(/^EXECUTION ─+$/),
      expect.stringMatching(/^ +Max concurrent crew members +4$/),
      expect.stringMatching(/^ +Max batch size +8$/),
      expect.stringMatching(/^ +Crew member execution +Background ▾$/),
      expect.stringMatching(/^ +Managed commands +Off ▾$/),
      expect.stringMatching(/^ +Auto-background commands +Off · Inactive$/),
      expect.stringMatching(/^ +Background shortcut +Alt\+↓ ▾$/),
      expect.stringMatching(/^HISTORY ─+$/),
      expect.stringMatching(/^ +Save child sessions +Off$/),
      expect.stringMatching(/^ +Retention \(days\) +14$/),
      HELP["Board mode"],
      expect.stringMatching(/^─+$/),
      expect.stringMatching(HINTS),
    ]);
    const toRightEdge = rows.filter((row) => /(?:json|─|Back)$/.test(row));
    expect(toRightEdge.map((row) => row.length)).toEqual(Array(7).fill(LARGE.columns));
    for (const section of SECTIONS.slice(1)) {
      expect(panel[panel.findIndex((row) => row.startsWith(section)) - 1], `the row above ${section}`).toBe("");
    }
  });

  it.each([LARGE, { columns: 60, rows: 30 }])("lines up the labels and the values at $columns×$rows", async (size) => {
    const pi = await openAtHome(size);

    expect(valuesIn(pi)).toEqual(DEFAULTS);
    expect(new Set(rowsIn(pi).map(({ columns }) => `${columns}`)).size).toBe(1);
  });

  it("tells names, values and help apart by weight and color", async () => {
    const pi = await openAtHome();

    const name = styleIn(pi, "TASKCREW");
    expect(name).toMatchObject({ bold: true, color: expect.any(String) });
    for (const section of SECTIONS) expect(styleIn(pi, section), section).toEqual(name);
    expect(styleIn(pi, "Settings")?.bold).toBe(true);
    expect(styleIn(pi, "Settings")?.color).not.toBe(name?.color);

    const label = styleIn(pi, "Visible tasks");
    const value = styleOf(
      "Auto",
      pi
        .written()
        .split("\n")
        .filter((line) => line.includes("Visible tasks"))
        .join("\n"),
    );
    expect(label?.bold).toBe(false);
    expect(value?.bold).toBe(true);
    expect(value?.color).not.toBe(label?.color);
    for (const text of ["Active and failed first", "Off"]) expect(styleIn(pi, text), text).toEqual(value);
    for (const text of ["settings.json", "Compact shows running"]) {
      expect(styleIn(pi, text)?.bold, text).toBe(false);
      expect([label?.color, value?.color], text).not.toContain(styleIn(pi, text)?.color);
    }
  });

  it("highlights the whole row of the selected setting, and no other", async () => {
    const pi = await openAtHome();
    const highlighted = () => LABELS.filter((label) => styleIn(pi, label)?.background);
    const bold = () => LABELS.filter((label) => styleIn(pi, label)?.bold);
    expect([highlighted(), bold()]).toEqual([["Board mode"], ["Board mode"]]);

    await press(pi, KEYS.down);

    expect([highlighted(), bold()]).toEqual([["Visible tasks"], ["Visible tasks"]]);
    const { background } = styleIn(pi, "Visible tasks")!;
    expect(styleIn(pi, "❯")?.background).toBe(background);
    expect(styleAtRightEdge(pi, "Visible tasks")?.background).toBe(background);
    expect(styleAtRightEdge(pi, "Board mode")?.background).toBeUndefined();
  });

  it("explains the selected setting, and says whether Enter changes or edits it", async () => {
    const pi = await openAtHome();

    for (const label of LABELS) {
      await select(pi, label);
      expect(helpIn(pi)).toBe(HELP[label]);
      const isNumber = /^\d+$/.test(DEFAULTS[label]);
      const hints = panelIn(pi).at(-1);
      if (label === "Auto-background commands") expect(hints).not.toMatch(/ Enter /);
      else expect(hints).toMatch(isNumber ? / Enter Edit / : / Enter Change /);
    }
  });

  it("says in the header that a change is saved, until the selection moves", async () => {
    const pi = await openAtHome();

    await enter(pi, "Board mode");
    await waitForSettingsFeedback({ screen: () => panelIn(pi)[0] ?? "" }, SAVED_HEADER);
    expect(JSON.parse(settingsText())).toMatchObject({ board: { mode: "full" } });
    expect(panelIn(pi)[0]).toHaveLength(LARGE.columns);
    const colors = ["✓ Saved", "settings.json", "Settings"].map((text) => styleIn(pi, text)?.color);
    expect(new Set(colors).size).toBe(3);

    await press(pi, KEYS.down);
    expect(panelIn(pi)[0]).toMatch(HEADER);
  });

  it("has the field for a number in the row of its setting, and is as before after Escape", async () => {
    const pi = await openAtHome();
    await select(pi, "Max batch size");
    const before = panelIn(pi);

    await press(pi, ENTER);
    expect(valuesIn(pi)).toEqual({ ...DEFAULTS, "Max batch size": expect.stringMatching(/\b8\b/) });
    expect(helpIn(pi)).toBe(EDIT_HELP);
    expect(panelIn(pi).at(-1)).toMatch(EDIT_HINTS);

    await type(pi, "12");
    await press(pi, KEYS.down);
    expect(selectedIn(pi)).toEqual(["Max batch size"]);
    expect(valuesIn(pi)["Max batch size"]).toMatch(/\b12\b/);

    await press(pi, KEYS.escape);
    expect(panelIn(pi)).toEqual(before);
  });

  it("has the error in place of the help, in a color of its own, until a valid number is saved", async () => {
    const pi = await openAtHome();
    await enter(pi, "Max batch size");
    await type(pi, "0");
    await press(pi, ENTER);

    expect(helpIn(pi)).toBe(EDIT_ERROR);
    expect(valuesIn(pi)["Max batch size"]).toMatch(/\b0\b/);
    expect(panelIn(pi)[0]).toMatch(HEADER);
    expect(panelIn(pi).at(-1)).toMatch(EDIT_HINTS);
    const error = styleIn(pi, EDIT_ERROR)?.color;
    expect(error).toBeDefined();
    expect(error).not.toBe(styleIn(pi, EDIT_HELP)?.color);

    await type(pi, "12");
    await press(pi, ENTER);
    await waitForSettingsFeedback({ screen: () => panelIn(pi)[0] ?? "" }, SAVED_HEADER);
    expect(valuesIn(pi)).toEqual({ ...DEFAULTS, "Max batch size": "12" });
    expect(helpIn(pi)).toBe(HELP["Max batch size"]);
  });

  it("keeps the sections, the whole help and the save feedback in a narrow terminal", async () => {
    const pi = await openAtHome({ columns: 60, rows: 30 });

    await enter(pi, "Save child sessions");

    await waitForSettingsFeedback({ screen: () => panelIn(pi).join("\n") }, "✓ Saved");
    expect(valuesIn(pi)).toEqual({ ...DEFAULTS, "Save child sessions": "On" });
    const headings = panelIn(pi).filter((row) => /^[A-Z ]+ ─+$/.test(row));
    expect(headings.map((row) => row.replace(/ ─+$/, ""))).toEqual(SECTIONS);
    expect(helpIn(pi)).toBe(HELP["Save child sessions"]);
    expect(panelIn(pi).at(-1)).toMatch(/\bEnter Change\b.*\bEsc\S* Back$/);
  });

  it("keeps the field, its error and the save feedback in a small terminal", async () => {
    const pi = await openAtHome(SMALL);
    await enter(pi, "Max batch size");
    await type(pi, "0");

    const refused = await press(pi, ENTER);
    expect(valuesIn(pi)["Max batch size"]).toMatch(/\b0\b/);
    expect(refused).toContain("✗ Enter a positive whole number");
    expect(refused).toMatch(/\bEnter Save\b.*\bEsc\S* Cancel$/m);

    await type(pi, "12");
    await press(pi, ENTER);
    await expectApplied(pi);
    expect(valuesIn(pi)).toMatchObject({ "Max batch size": "12" });
  });
});

describe("the settings file", slow, () => {
  const custom = {
    theme: { accent: "teal" },
    maxBatchSize: 3,
    history: { retentionDays: 30, comment: "Ask first" },
    board: { order: "newest", comment: "For demos" },
  };

  it("keeps everything else that it has by the time of a change, also what the user wrote since the last task", async () => {
    const pi = await openPi(await scoutHome());
    await pi.delegate([scout("Review auth")]);
    await writeSettings(JSON.stringify(custom));

    await openSettings(pi);
    const shown = { "Show first": "Newest first", "Max batch size": "3", "Retention (days)": "30" };
    expect(valuesIn(pi)).toEqual({ ...DEFAULTS, ...shown });
    await enter(pi, "Board mode");
    await expectSaved({ ...custom, board: { ...custom.board, mode: "full" } });
    await enter(pi, "Save child sessions");

    await expectSaved({
      ...custom,
      board: { ...custom.board, mode: "full" },
      history: { ...custom.history, enabled: true },
    });
  });

  // Creating a link to a file needs extra rights on Windows.
  it.skipIf(process.platform === "win32")("stays a link if it is one, with the change saved behind it", async () => {
    const pi = await openPi(await scoutHome());
    const target = await writeFileIn(await makeTempDir(), "settings.json", JSON.stringify(custom));
    const link = settingsOf(getAgentDir());
    await mkdir(ownDirOf(getAgentDir()), { recursive: true });
    await symlink(target, link);

    await openSettings(pi);
    await enter(pi, "Board mode");

    await expectSaved({ ...custom, board: { ...custom.board, mode: "full" } });
    expect(readlinkSync(link)).toBe(target);
  });

  it.each([
    ["JSON", '{ "maxConcurrency": '],
    ["maxConcurrency", '{ "maxConcurrency": 0 }'],
    ["board", '{ "board": "full" }'],
    ["board.mode", '{ "board": { "mode": "wide" } }'],
    ["board.maxTasks", '{ "board": { "maxTasks": 4 } }'],
    ["board.order", '{ "board": { "order": "oldest" } }'],
  ])("is left as it is while its %s is invalid, until the user has corrected it", async (named, content) => {
    const pi = await openPi(await scoutHome());
    const file = await writeSettings(content);

    pi.command("/taskcrew settings");
    // A long path can wrap.
    const screen = () => pi.screen().replace(/\s+/g, "");
    await waitForSettingsFeedback({ screen }, /taskcrew[\\/]settings\.json/, named);
    await press(pi, ENTER, KEYS.down, ENTER);
    expect(settingsText()).toBe(content);

    await press(pi, KEYS.escape);
    await writeFile(file, JSON.stringify(custom));
    await openSettings(pi);
    await enter(pi, "Board mode");
    await expectSaved({ ...custom, board: { ...custom.board, mode: "full" } });
  });
});

describe("changed settings", slow, () => {
  const expectOnBoard = (pi: Pi, numbers: string[]) =>
    vi.waitFor(async () => expect(numbersIn((await pi.panes()).live)).toEqual(numbers), patient);

  it("survive a restart, and the board of the next run follows them", async () => {
    const home = await scoutHome({ subagentExecution: "foreground" });
    const pi = await openPi(home);
    await openSettings(pi);
    for (const label of ["Board mode", "Visible tasks", "Show first", "Save child sessions"] as const) {
      await enter(pi, label);
    }
    await setNumber(pi, "Max concurrent crew members", 3);
    await setNumber(pi, "Max batch size", 5);
    await setNumber(pi, "Retention (days)", 30);
    await pi.close();

    const restarted = await openPi(home);
    await openSettings(restarted);
    expect(valuesIn(restarted)).toEqual({
      ...DEFAULTS,
      "Crew member execution": "Foreground ▾",
      "Board mode": "Full",
      "Visible tasks": "3",
      "Show first": "Newest first",
      "Max concurrent crew members": "3",
      "Max batch size": "5",
      "Save child sessions": "On",
      "Retention (days)": "30",
    });
    // The extension trusts the file that it has written itself.
    expect((await loadConfig(home)).history).toEqual({ enabled: true, retentionDays: 30 });
    await press(restarted, KEYS.escape);

    await restarted.delegate(tasks.map(scout), 3);
    await restarted.finish("Review cache");

    const { live } = await restarted.panes();
    expect(numbersIn(live)).toEqual(["#4", "#3", "#2"]);
    expect(live).toMatch(/#3\b.*✓ Completed|✓ Completed.*#3\b/);
    expect(live).toMatch(/\b1 more\b/);
  });

  it.each<[Label, after: string[]]>([
    ["Board mode", ["#5", "#3", "#1", "#2", "#4"]],
    ["Visible tasks", ["#5", "#3", "#1"]],
    ["Show first", ["#5", "#3", "#2", "#1"]],
  ])("in '%s' show on the current board at once, while its tasks keep running", async (label, after) => {
    const pi = await openPi(await scoutHome({ subagentExecution: "foreground" }));
    await pi.delegate([...tasks, "Review errors"].map(scout), 4);
    await pi.finish("Review billing", failed("Model overloaded"));
    await pi.finish("Review docs");
    await expectOnBoard(pi, ["#5", "#3", "#1", "#2"]);

    await openSettings(pi);
    await enter(pi, label);
    await expectApplied(pi);
    await press(pi, KEYS.escape);

    await expectOnBoard(pi, after);
    expect(pi.runs.map(({ finished }) => finished)).toEqual([false, true, false, true, false]);
  });

  it("in the concurrency start queued tasks in order, or hold them back, but cancel none", async () => {
    const pi = await openPiWith({ maxConcurrency: 1 });
    await pi.delegate(tasks.map(scout), 1);
    const finished = () => pi.runs.map((run) => run.finished);
    await openSettings(pi);

    await setNumber(pi, "Max concurrent crew members", 3);
    await waitForStartedTasks(pi.runs, 3);
    expect(startedTasks(pi.runs)).toEqual(tasks.slice(0, 3));
    await setNumber(pi, "Max concurrent crew members", 1);
    expect(finished()).toEqual([false, false, false]);

    await pi.finish("Review auth");
    await pi.finish("Review billing");
    expect(startedTasks(pi.runs)).toEqual(tasks.slice(0, 3));
    expect(finished()).toEqual([true, true, false]);
    await pi.finish("Review cache");
    await waitForStartedTasks(pi.runs, 4);
    expect(startedTasks(pi.runs)).toEqual(tasks);
    expect(finished()).toEqual([true, true, true, false]);
  });

  it("in the batch size apply to the next call, but not to a batch that already runs", async () => {
    const pi = await openPi(await scoutHome({ subagentExecution: "foreground" }));
    const batch = { tasks: tasks.slice(0, 3).map(scout) };
    await pi.delegate([batch], 3, [batch]);

    await openSettings(pi);
    await setNumber(pi, "Max batch size", 2);
    await press(pi, KEYS.escape);
    for (const { task } of batch.tasks) await pi.finish(task);
    await pi.parentReplied();

    expect(pi.runs).toHaveLength(3);
    const results = pi.contexts[0]!.flatMap((message) => (message.role === "toolResult" ? [message] : []));
    expect(results.map(({ isError }) => isError)).toEqual([false, true]);
    expect(JSON.stringify(results[1]!.content)).toMatch(/\bat most 2\b/);
  });

  it("in the history apply to the next task, but not to one that already runs", async () => {
    const { pi } = await openSavedPi();
    await pi.delegate([scout("Review auth")], 1, [scout("Review billing")]);

    await openSettings(pi);
    await enter(pi, "Save child sessions");
    await expectApplied(pi);
    await expectSaved({ history: { enabled: true } });
    await press(pi, KEYS.escape);
    await pi.finish("Review auth");
    await vi.waitFor(() => expect(startedTasks(pi.runs)).toEqual(["Review auth", "Review billing"]), patient);

    expect(pi.runs.map(({ options }) => options.history !== undefined)).toEqual([false, true]);
  });

  it("in the retention remove expired history only at the next start", async () => {
    const home = await scoutHome();
    const pi = await openPi(home);
    const { file } = await writtenSession(home.agentDir);
    await writeFile(recordOf(file), jsonl({ pid: 1 }, { completedAt: Date.now() - 4 * DAY_MS }));

    await openSettings(pi);
    await setNumber(pi, "Retention (days)", 3);
    expect(existsSync(file)).toBe(true);
    await pi.close();
    await openPi(home);

    expect(existsSync(file)).toBe(false);
  });
});
