import { readFile } from "node:fs/promises";
import { afterEach, expect, it, vi } from "vitest";
import * as config from "../src/config.js";
import { runAgent } from "../src/runner.js";
import { delayOperation, waitPastShortDeadline } from "./fixtures/short-wait.js";
import { ENTER } from "./support/activity.js";
import { startedTasks, waitForStartedTasks } from "./support/delegation.js";
import { LARGE, openPi, scout, tasks, waitForSettingsFeedback, type Pi } from "./support/display.js";
import { press } from "./support/history-view.js";
import { KEYS, patient, scoutHome } from "./support/inspection.js";
import { waitForSettingsSelection, writeSettings } from "./support/settings.js";

vi.mock("../src/runner.js");
afterEach(() => vi.restoreAllMocks());

const backspace = "\x7f";
const saved = /^TASKCREW +Settings +✓ Saved\b/m;
const selected = (screen: string) => screen.match(/^❯ +.+$/gm) ?? [];
const numberKeys = (value: string) => [ENTER, backspace, ...value, ENTER];
const settingsPath = /taskcrew[\\/]settings\.json/;
const invalidMaxTasks = /board\.maxTasksmustbeoneof[^.]+,got4\./;

async function openSettings(pi: Pi) {
  pi.command("/taskcrew settings");
  await vi.waitFor(() => expect(selected(pi.screen()), "the selected setting").toHaveLength(1), patient);
}

function waitForDelayedSelection(pi: Pi, release: () => void) {
  return waitPastShortDeadline(
    () => expect(selected(pi.screen()), "the selected setting").toHaveLength(1),
    "to have a length of 1 but got +0",
    () => waitForSettingsSelection(pi),
    release,
  );
}

it("waits for the initial selection before editing Max concurrent crew members", { timeout: 30_000 }, async () => {
  const home = await scoutHome();
  const file = await writeSettings(home.agentDir, { maxConcurrency: 6 });
  const pi = await openPi(home);
  const loading = delayOperation(config.readConfig);
  vi.spyOn(config, "readConfig").mockImplementationOnce(loading.run);
  const before = await readFile(file, "utf8");

  pi.command("/taskcrew settings");
  await waitForDelayedSelection(pi, loading.release);
  expect(selected(pi.screen())).toEqual([expect.stringMatching(/Board mode +Compact$/)]);
  await press(pi, KEYS.down, KEYS.down, KEYS.down, ENTER, backspace, "1", "2", KEYS.escape);
  expect(selected(pi.screen())).toEqual([expect.stringMatching(/Max concurrent crew members +6$/)]);
  expect(await readFile(file, "utf8")).toBe(before);
  expect(await press(pi, ...numberKeys("0"))).toContain("✗ Enter a positive whole number");
  expect(await readFile(file, "utf8")).toBe(before);

  await press(pi, backspace, "7", ENTER);
  await waitForSettingsFeedback(pi, saved);
  expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ maxConcurrency: 7 });
});

it("rejects if the settings never have exactly one selected row", { timeout: 30_000 }, async () => {
  const screen = () => "TASKCREW   Settings\n❯  Board mode  Compact\n❯  Max concurrent crew members  4";
  await expect(waitForSettingsSelection({ screen })).rejects.toThrow();
});

it(
  "rejects within a deadline when the settings path is visible without the validation error",
  { timeout: 30_000 },
  async () => {
    const screen = () => "TASKCREW   Settings   taskcrew/settings.json";
    expect(screen()).toMatch(settingsPath);
    expect(screen()).not.toMatch(invalidMaxTasks);
    await expect(waitForSettingsFeedback({ screen }, settingsPath, invalidMaxTasks)).rejects.toThrow(/board/);
  },
);

it.each([
  {
    name: "board mode",
    down: 0,
    shown: /Board mode +Full$/,
    change: { board: { mode: "full" } },
    size: LARGE,
    feedback: saved,
  },
  {
    name: "corrected number",
    down: 4,
    shown: /Max batch size +12$/,
    change: { maxBatchSize: 12 },
    size: LARGE,
    feedback: saved,
    correctNumber: true,
  },
  {
    name: "history opt-in in a narrow terminal",
    down: 8,
    shown: /Save child sessions +On$/,
    change: { history: { enabled: true } },
    size: { columns: 60, rows: 30 },
    feedback: /✓ Saved/,
  },
])(
  "waits for the save confirmation for $name",
  { timeout: 30_000 },
  async ({ down, shown, change, size, feedback, correctNumber }) => {
    const home = await scoutHome();
    const pi = await openPi(home, { size });
    await openSettings(pi);
    await press(pi, ...Array<string>(down).fill(KEYS.down));
    if (correctNumber) {
      expect(await press(pi, ...numberKeys("0"))).toContain("✗ Enter a positive whole number");
      await press(pi, backspace, "1", "2");
    }
    const saving = delayOperation(config.saveConfig);
    vi.spyOn(config, "saveConfig").mockImplementationOnce(saving.run);

    pi.press(ENTER);
    await waitPastShortDeadline(
      () => expect(pi.screen()).toMatch(feedback),
      /to match/,
      () => waitForSettingsFeedback(pi, feedback),
      saving.release,
    );
    expect(selected(pi.screen())).toEqual([expect.stringMatching(shown)]);
    expect(JSON.parse(await readFile(config.settingsFile(home.agentDir), "utf8"))).toEqual(change);
  },
);

it(
  "waits for the invalid board.maxTasks notice without changing the file, then opens after correction",
  { timeout: 30_000 },
  async () => {
    const home = await scoutHome();
    const pi = await openPi(home);
    const invalid = '{ "board": { "maxTasks": 4 } }';
    const file = await writeSettings(home.agentDir, invalid);
    const read = config.readConfig;
    const loading = delayOperation(read);
    const readConfig = vi.spyOn(config, "readConfig").mockImplementationOnce(loading.run);
    const screen = () => pi.screen().replace(/\s+/g, "");
    const expectNotice = () => {
      const shown = screen();
      expect(shown).toMatch(settingsPath);
      expect(shown).toMatch(invalidMaxTasks);
    };

    pi.command("/taskcrew settings");
    await waitPastShortDeadline(
      expectNotice,
      /to match/,
      () => waitForSettingsFeedback({ screen }, settingsPath, invalidMaxTasks),
      loading.release,
    );
    expectNotice();
    await press(pi, ENTER, KEYS.down, ENTER);
    expect(await readFile(file, "utf8")).toBe(invalid);
    await press(pi, KEYS.escape);

    await writeSettings(home.agentDir, { board: { maxTasks: 5 } });
    const reopening = delayOperation(read);
    readConfig.mockImplementationOnce(reopening.run);
    pi.command("/taskcrew settings");
    await waitForDelayedSelection(pi, reopening.release);
    await press(pi, ENTER);
    await waitForSettingsFeedback(pi, saved);
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ board: { mode: "full", maxTasks: 5 } });
  },
);

it(
  "waits for the first three queued tasks in order after raising concurrency and cancels none when lowering it",
  { timeout: 30_000 },
  async () => {
    const home = await scoutHome();
    await writeSettings(home.agentDir, { maxConcurrency: 1 });
    const pi = await openPi(home);
    await pi.delegate(tasks.map(scout), 1);
    const start = delayOperation(vi.mocked(runAgent).getMockImplementation()!);
    vi.mocked(runAgent).mockImplementation(start.run);
    await openSettings(pi);
    await press(pi, KEYS.down, KEYS.down, KEYS.down, ...numberKeys("3"));
    await vi.waitFor(() => expect(pi.screen()).toMatch(saved), patient);

    await waitPastShortDeadline(
      () => expect(startedTasks(pi.runs)).toEqual(tasks.slice(0, 3)),
      /to deeply equal/,
      () => waitForStartedTasks(pi.runs, 3),
      start.release,
    );
    expect(startedTasks(pi.runs)).toEqual(tasks.slice(0, 3));
    await press(pi, ...numberKeys("1"));
    await waitForSettingsFeedback(pi, saved);
    expect(JSON.parse(await readFile(config.settingsFile(home.agentDir), "utf8"))).toEqual({ maxConcurrency: 1 });
    expect(pi.runs.map(({ options, finished }) => [options.signal?.aborted, finished])).toEqual(
      Array.from({ length: 3 }, () => [false, false]),
    );

    await pi.finish(tasks[0]!);
    await pi.finish(tasks[1]!);
    expect(startedTasks(pi.runs)).toEqual(tasks.slice(0, 3));
    await pi.finish(tasks[2]!);
    await waitForStartedTasks(pi.runs, 4);
    expect(startedTasks(pi.runs)).toEqual(tasks);
    await pi.finish(tasks[3]!);
    await pi.parentReplied();
  },
);
