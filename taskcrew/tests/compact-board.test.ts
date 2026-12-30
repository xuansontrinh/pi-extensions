import { CURSOR_MARKER, Text, visibleWidth, type Component, type TUI } from "@earendil-works/pi-tui";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createLiveArea, renderLive, type TaskStatus, type TaskView } from "../src/renderer.js";
import type { Progress } from "../src/types.js";
import {
  dispatchRuns,
  ENTER,
  inspectFirstTask,
  inspectTasks,
  progressOf,
  reportedProgress,
  toolEnd,
  toolStart,
} from "./support/activity.js";
import { failed } from "./support/delegation.js";
import { LARGE, openPiRunning, rowsOf, scout, SMALL, type Pi } from "./support/display.js";
import { KEYS, NOW, plain, plainTheme, taskView } from "./support/inspection.js";
import {
  boardRows as board,
  headerOf,
  isRule,
  namingTheme,
  styleOf,
  taskBlocks,
  terminalLayouts,
} from "./support/layout.js";

vi.mock("../src/runner.js");

const read = (id: string, path = "/work/session.ts") => [toolStart(id, "read", { path }), toolEnd(id, "read", "text")];
const sixReads = () => Array.from({ length: 6 }, (_, index) => read(`call-${index}`, `/work/part-${index}.ts`)).flat();
const callCount = (count: number) => new RegExp(`\\b${count} (?:tool )?(?:calls?|tools?)\\b`);

const running = taskView({
  id: "2",
  title: "Token expiry",
  startedAt: NOW - 12_000,
  ...progressOf(...read("a"), toolStart("b", "read"), toolEnd("b", "read", "", true), toolStart("c", "grep")),
});
const failure = taskView({
  id: "3",
  title: "Invoice rounding",
  status: "failed",
  startedAt: NOW - 100_000,
  endedAt: NOW - 35_000,
  error: "Model overloaded",
  ...progressOf(...read("a")),
});
const queued = taskView({ id: "4", title: "Stale entries", status: "queued" });
const ended = (id: string, title: string, status: TaskStatus = "completed") =>
  taskView({ id, title, status, startedAt: NOW - 9000, endedAt: NOW, output: "Fine" });
const links = ended("1", "Broken links");
const exported = ended("5", "Unused exports");
const cancelled = ended("6", "Slow queries", "cancelled");

const active = [running, failure, queued];
const inactive = [links, exported, cancelled];
const views = [links, ...active, exported, cancelled];
const parts = Array.from({ length: 12 }, (_, index) =>
  taskView({ id: `${index + 10}`, title: `Part ${String.fromCharCode(65 + index)}` }),
);
const COUNTS = ["1 running", "1 failed", "1 queued", "2 completed", "1 cancelled"];

const titlesOf = (tasks: readonly TaskView[]) => tasks.map(({ title }) => title!);
const titlesIn = (rows: string[], tasks = views) =>
  rows.flatMap((row) => titlesOf(tasks).filter((title) => row.includes(title)));

/** The live area as it is without any choices, in a terminal where other components take some of the lines. */
function liveArea(
  tasks: TaskView[],
  { lines = 40, columns = 100, otherLines = 0, theme = plainTheme, waiting = false } = {},
) {
  const children: Component[] = [new Text("", 0, 0)];
  const tui = { children, terminal: { columns, rows: lines }, requestRender: () => undefined };
  const area = createLiveArea(
    tui as unknown as TUI,
    theme,
    () => tasks,
    () => ({ waiting }),
  );
  onTestFinished(() => area.dispose());
  children.push(area, new Text(Array<string>(otherLines).fill("other").join("\n"), 0, 0));
  return area.render(columns);
}

describe("the compact board", () => {
  it("has its name and the counts on the left, and the way to inspect on the right", () => {
    const header = headerOf(board(views));

    expect(header).toMatch(new RegExp(`^TASKCREW +${COUNTS.join(" · ")} +/taskcrew to inspect$`));
    expect(visibleWidth(header)).toBe(100);
  });

  it.each(terminalLayouts)("shows the available chat shortcuts at $width columns in $palette", ({ width, theme }) => {
    for (const [backgroundShortcut, hint] of [
      ["alt+down", "Alt+↓ Background all  "],
      ["ctrl+alt+b", "Ctrl+Alt+B Background all  "],
      ["off", ""],
    ] as const) {
      const rows = board(active, { backgroundShortcut, width, theme });
      expect(rows.at(-1)).toBe(`${hint}/taskcrew Tasks`);
      expect(rows.join("\n")).not.toContain("S Settings");
      expect(taskBlocks(rows).map((block) => block.length)).toEqual(Array(3).fill(width === 60 ? 2 : 1));
    }
  });

  it.each(terminalLayouts)("fits the waiting line at $width columns in $palette", ({ width, theme }) => {
    const notice = "↳ Background results · waiting for Pi to finish this turn";
    const options = { theme, columns: width, waiting: true };
    expect(plain(liveArea([], options))).toBe(notice);
    const rows = liveArea(active, { ...options, otherLines: 33 });
    expect(rows.length).toBeLessThanOrEqual(7);
    expect(plain(rows).split("\n")[0]).toBe(notice);
    expect(plain(rows)).toContain("1 running");
    if (theme === namingTheme) expect(styleOf(notice, rows[0]!)?.color).toBe("warning");
  });

  it("lists only the active and failed tasks", () => {
    const blocks = taskBlocks(board(views));

    expect(blocks).toHaveLength(3);
    expect(titlesIn(blocks.flat()).toSorted()).toEqual(titlesOf(active).toSorted());
  });

  it("is set apart by a line above it, and by another one above the count of the other tasks", () => {
    const shown = board([...views, ...parts], { maxRows: 5 });

    const more = shown.findIndex((row) => /\d more\b/.test(row));
    expect(shown.flatMap((row, index) => (isRule(row) ? [index] : []))).toEqual([0, more - 1]);
    for (const row of [shown[0]!, shown[more - 1]!]) expect(visibleWidth(row)).toBe(100);
  });

  it("gives up these lines before it leaves out a task", () => {
    expect(titlesIn(board(active, { rows: 4 }))).toHaveLength(3);
    expect(titlesIn(board(parts, { rows: 7, maxRows: 5 }), parts)).toHaveLength(5);
  });

  it("accents the names, bolds the titles, mutes counts and task kinds, and colors each status", () => {
    const written = liveArea(views, { theme: namingTheme }).join("\n");

    expect(styleOf("TASKCREW", written)).toMatchObject({ bold: true, color: "accent" });
    for (const { title } of active) expect(styleOf(title!, written)?.bold).toBe(true);
    expect(styleOf(running.agent, written)).toMatchObject({ bold: true, color: "accent" });
    for (const text of ["1 running", "2 completed", "Crew "]) {
      expect(styleOf(text, written)).toMatchObject({ bold: false, color: expect.stringMatching(/^(?:muted|dim)$/) });
    }
    expect(styleOf("───", written)?.color).toMatch(/^(?:muted|dim|border|borderMuted)$/);
    const colors = ["▶ Running", "✗ Failed", "Queued"].map((status) => styleOf(status, written)?.color);
    expect(new Set([...colors, undefined]).size).toBe(4);
  });

  it("numbers every task, including those with missing, unique or shared titles", () => {
    const untitled = taskView({ id: "7" });
    const same = ["8", "9"].map((id) => ({ ...running, id, title: "Stale tokens" }));

    const shown = board([running, untitled, ...same]).join("\n");

    expect(shown.match(/#\d+/g)?.toSorted()).toEqual(["#2", "#7", "#8", "#9"]);
  });

  it("shows the tool calls and the elapsed time of each task, which stands still once the task has failed", () => {
    const rowOf = ({ title }: TaskView) => board(views).find((row) => row.includes(title!));

    expect(rowOf(running)).toMatch(callCount(3));
    expect(rowOf(running)).toContain("12s");
    expect(rowOf(failure)).toMatch(callCount(1));
    expect(rowOf(failure)).toContain("1m 5s");
  });

  it("is only a header once every task has succeeded or was cancelled", () => {
    const shown = board(inactive);

    expect(shown.filter((row) => !isRule(row))).toHaveLength(1);
    for (const text of ["2 completed", "1 cancelled", "/taskcrew"]) expect(headerOf(shown)).toContain(text);
  });

  it("counts every task in its header when there is no room to list them", () => {
    for (const rows of [1, 2, 3]) {
      const shown = board(views, { rows });
      expect(shown.length).toBeLessThanOrEqual(rows);
      for (const text of COUNTS) expect(headerOf(shown)).toContain(text);
    }
  });

  it("keeps the counts, the command and the status of each task in 40 columns", () => {
    const shown = board([running, failure], { width: 40 });

    for (const text of [/1 running|▶1/, /1 failed|✗1/, /\/taskcrew/]) expect(headerOf(shown)).toMatch(text);
    const rows = taskBlocks(shown).flat();
    expect(rows).toContainEqual(expect.stringMatching(/▶ Running/));
    expect(rows).toContainEqual(expect.stringMatching(/✗ Failed/));
  });
});

describe("the choices for the board", () => {
  it("include a full mode, which lists every status, active and failed tasks first", () => {
    const shown = board(views, { mode: "full" });

    for (const text of COUNTS) expect(headerOf(shown)).toContain(text);
    const listed = titlesIn(shown);
    expect(listed.slice(0, 3).toSorted()).toEqual(titlesOf(active).toSorted());
    expect(listed.slice(3).toSorted()).toEqual(titlesOf(inactive).toSorted());
  });

  it.each([
    ["compact", active],
    ["full", views],
  ] as const)("include the newest tasks first in %s mode", (mode, listed) => {
    expect(titlesIn(board(views, { mode, order: "newest" }))).toEqual(titlesOf(listed.toReversed()));
  });

  it("list running, failed and queued tasks in turn otherwise, with the newest first in each status", () => {
    const statuses: TaskStatus[] = ["running", "queued", "failed", "running", "queued", "failed"];
    const mixed = statuses.map((status, index) => ({ ...parts[index]!, status }));

    const expected = [3, 0, 5, 2, 4, 1].map((index) => mixed[index]!);
    expect(titlesIn(board(mixed), mixed)).toEqual(titlesOf(expected));
  });

  /** Returns how many tasks the board lists, once it counts the others. */
  function listedNextToCount(shown: string[]) {
    const { length } = titlesIn(shown, parts);
    expect(shown.join("\n")).toMatch(new RegExp(`\\b${parts.length - length} more\\b`));
    return length;
  }

  it.each([3, 5, 8, 10] as const)(
    "include a limit of %i tasks, which leaves out the header and the count of the other tasks",
    (maxRows) => {
      const shown = board([...parts, links, exported], { rows: 20, maxRows });

      expect(listedNextToCount(shown)).toBe(maxRows);
      const allListed = board(parts.slice(0, maxRows), { rows: 20, maxRows });
      expect(titlesIn(allListed, parts)).toHaveLength(maxRows);
      expect(allListed.join("\n")).not.toMatch(/\bmore\b/);
    },
  );

  it("say how many of the other tasks have which status", () => {
    const waiting = parts.slice(0, 6).map((view) => ({ ...view, status: "queued" as const }));

    const shown = board([...waiting, ...parts.slice(6)], { maxRows: 3 });

    expect(shown.at(-2)).toMatch(/\b9 more · 3 running · 6 queued\b/);
    expect(shown.at(-1)).toBe("/taskcrew Tasks");
  });

  it("never make the board higher than the room there is", () => {
    const shown = board(parts, { rows: 4, maxRows: 8 });

    expect(shown.length).toBeLessThanOrEqual(4);
    expect(listedNextToCount(shown)).toBeGreaterThan(0);
  });

  it.each([
    [14, 2],
    [15, 4],
    [24, 4],
    [25, 5],
    [39, 5],
    [40, 6],
    [59, 6],
    [60, 10],
  ])("default to an automatic limit, which in a terminal of %i lines is %i tasks", (lines, expected) => {
    for (const columns of [100, 40]) {
      const shown = plain(liveArea(parts, { lines, columns })).split("\n");

      expect(listedNextToCount(shown)).toBe(expected);
    }
  });

  it("list fewer tasks automatically when the editor leaves less room", () => {
    const shown = plain(liveArea(parts, { otherLines: 33 })).split("\n");

    expect(shown.length).toBeLessThanOrEqual(7);
    expect(headerOf(shown)).toContain("12 running");
    expect(listedNextToCount(shown)).toBeGreaterThan(0);
  });

  it("leave out queued tasks before running and failed ones, unless the newest come first", () => {
    const waiting = parts.map((view) => ({ ...view, status: "queued" as const }));
    const mixed = [running, failure, ...waiting];

    const listed = titlesIn(board(mixed, { maxRows: 5 }), mixed);
    expect(listed).toHaveLength(5);
    expect(listed).toEqual(expect.arrayContaining(titlesOf([running, failure])));
    const newest = titlesIn(board(mixed, { maxRows: 5, order: "newest" }), mixed);
    expect(newest).toEqual(titlesOf(waiting.toReversed()).slice(0, 5));
  });
});

const calls = [scout("Review auth"), scout("Review billing")];

async function report(pi: Pi, run: number, progress: Progress) {
  pi.runs[run]!.options.onProgress?.(progress);
  await pi.settle();
}

describe("the board in Pi", { timeout: 20_000 }, () => {
  it("counts a tool call that was unfinished when the task failed", async () => {
    const pi = await openPiRunning(calls);
    await report(pi, 0, progressOf(...read("a"), ...read("b"), toolStart("c", "grep")));

    await pi.finish("Review auth", failed("Model overloaded"));

    expect(rowsOf("Review auth", (await pi.panes()).live)).toMatch(callCount(3));
  });

  it("counts the tool calls of a long task that are no longer kept for display", async () => {
    const records = Array.from({ length: 60 }, (_, index) => read(`call-${index}`)).flat();
    const progress = await reportedProgress(...records);
    const pi = await openPiRunning(calls);

    await report(pi, 0, progress);

    expect(rowsOf("Review auth", (await pi.panes()).live)).toMatch(callCount(60));
  });

  it("counts only the tasks of the current run", async () => {
    const pi = await openPiRunning(calls);
    for (const { task } of calls) await pi.finish(task);
    await pi.parentReplied();

    await pi.delegate([scout("Review cache")], 3);

    const { live } = await pi.panes();
    expect(live).toContain("1 running");
    expect(live).not.toContain("completed");
  });
});

const SYMBOLS = { running: "▶", failed: "✗" } satisfies Partial<Record<TaskStatus, string>>;
type Shown = keyof typeof SYMBOLS;

const statusColor = (status: Shown, written: string) => styleOf(SYMBOLS[status], written)?.color;

describe("status cues in Pi", { timeout: 20_000 }, () => {
  async function openWithFailure() {
    const pi = await openPiRunning(calls);
    pi.theme("dark");
    dispatchRuns(pi);
    await pi.finish("Review auth", failed("Model overloaded"));
    await report(pi, 1, { ...progressOf(), output: "Notes" });
    return pi;
  }

  /** Changes what is on screen and returns what Pi wrote for it. */
  async function writtenBy(pi: Pi, change: () => void) {
    const start = pi.written().length;
    change();
    await pi.settle();
    return pi.written().slice(start);
  }

  function expectCue(pi: Pi, status: Shown) {
    expect(pi.screen()).toContain(SYMBOLS[status]);
    expect(pi.screen()).toMatch(new RegExp(status, "i"));
  }

  it("come with a background for what is selected in the list and in the inspector", async () => {
    const pi = await openPiRunning(calls);
    pi.theme("dark");
    dispatchRuns(pi);
    await report(pi, 0, progressOf(toolStart("a", "grep"), toolStart("b", "find")));

    const list = await writtenBy(pi, () => pi.command("/taskcrew"));
    const rows = list.split(/[\r\n]|\x1b\[[\d;]*[ABGH]/).filter((row) => /^[› ] #\d+/.test(plain([row])));
    expect(rows).toHaveLength(2);
    expect(styleOf("#2", rows[0]!)?.background).toBeDefined();
    expect(styleOf("#1", rows[1]!)).toMatchObject({ bold: false });
    expect(styleOf("#1", rows[1]!)?.background).toBeUndefined();
    const inspected = await writtenBy(pi, () => [ENTER, KEYS.right].forEach((key) => pi.press(key)));
    expect(styleOf("find", inspected)?.background).toBeDefined();
    expect(styleOf("grep", inspected)?.background).toBeUndefined();
  });

  it.each<[string, (pi: Pi) => unknown, RegExp]>([
    ["on the board", () => undefined, /\/taskcrew/],
    ["in the list", (pi) => pi.command("/taskcrew"), /\bEsc Back\b/],
  ])("have their own theme colors %s, and stay legible after a resize and a change of theme", async (_, open, hint) => {
    const pi = await openWithFailure();
    open(pi);
    await pi.settle();
    const colors = (written: string) => (["running", "failed"] as const).map((status) => statusColor(status, written));
    const dark = colors(pi.written());
    expect(new Set(dark).size).toBe(2);
    expect(dark).not.toContain(undefined);

    const light = colors(await writtenBy(pi, () => pi.theme("light")));
    expect(new Set([...dark, ...light]).size).toBe(4);
    await writtenBy(pi, () => pi.resize(SMALL));

    for (const status of ["running", "failed"] as const) expectCue(pi, status);
    expect(pi.screen()).toMatch(hint);
  });

  it("have their own theme colors in the inspector, and stay legible after a resize and a change of theme", async () => {
    const pi = await openWithFailure();
    await inspectFirstTask(pi);
    const runningDark = statusColor("running", await writtenBy(pi, () => pi.press(KEYS.left)));
    expectCue(pi, "running");
    const failedDark = statusColor("failed", await writtenBy(pi, () => pi.press(KEYS.right)));
    expectCue(pi, "failed");
    const failedLight = statusColor("failed", await writtenBy(pi, () => pi.theme("light")));

    const colors = [failedDark, runningDark, failedLight];
    expect(colors).not.toContain(undefined);
    expect(new Set(colors).size).toBe(3);

    await writtenBy(pi, () => pi.resize(SMALL));
    expectCue(pi, "failed");
    pi.press(KEYS.left);
    await pi.settle();
    expectCue(pi, "running");
  });

  it.each([LARGE, SMALL])("keep the scrollback as activity comes and goes at $columns×$rows", async (size) => {
    const pi = await openPiRunning(calls, { size });
    pi.hideSpinner();
    dispatchRuns(pi);
    await pi.note(...Array.from({ length: 40 }, (_, index) => `Earlier line ${index}`));
    const records = sixReads();

    for (let count = 1; count <= records.length; count++) {
      await report(pi, count % 2, progressOf(...records.slice(0, count)));
    }
    expect(pi.screen()).toContain("2 running");
    await pi.finish("Review billing", failed("Model overloaded"));
    await pi.finish("Review auth");
    await pi.parentReplied();

    expect(pi.scrollbackClears()).toBe(0);
  });
});

it("a narrow inspector hints at the main keys, and the other keys still work", () => {
  const both = ["1", "2"].map((id) => taskView({ id, task: "Original wording", ...progressOf(...sixReads()) }));
  const { screen, press } = inspectTasks(both, { width: 40, height: 24 });
  expect(screen()).toContain("↑↓ Select · Enter Details · Esc Back");
  expect(screen()).not.toMatch(/part-0|Original wording/);

  expect(press("h", ...Array<string>(10).fill(KEYS.up))).toContain("part-0");
  expect(press("p")).toContain("Original wording");
  expect(press("p", KEYS.left)).toContain("#2");
  const list = press("l");
  for (const number of ["#1", "#2"]) expect(list).toContain(number);
});

describe("control sequences from a child", () => {
  const CONTROLS = ["\x1b[2J\x1b[3J", "\x1b]0;hijacked\x07", "\x9b5;5H"];
  const hostile = (text: string) => `${text}${CONTROLS.join("")}`;
  const view = taskView({
    title: "Token expiry",
    ...progressOf(
      toolStart("a", "read", { path: `/work/${hostile("ses")}sion.ts`, note: hostile("argument") }),
      toolEnd("a", "read", hostile("result")),
      toolStart("b", hostile("release"), { target: hostile("argument") }),
    ),
  });

  it("never leave the board, which still names the running tool", () => {
    const shown = renderLive([view], { now: NOW, rows: 10, width: 100 }).join("\n");

    expect(shown).toMatch(callCount(2));
    expect(shown).toContain("release");
    for (const control of CONTROLS) expect(shown).not.toContain(control);
  });

  it.each([
    [100, 40],
    [40, 10],
    [24, 10],
  ])("never leave the inspector at %i×%i, where every frame of a task and of the list fits", (width, height) => {
    const { inspector, press } = inspectTasks([view], { width, height });
    const [pagesUp, pagesDown] = [KEYS.pageUp, KEYS.pageDown].map((key) => Array<string>(30).fill(key));
    const keys = ["h", KEYS.up, ENTER, KEYS.down, ENTER, ...pagesUp!, ...pagesDown!, "l", KEYS.down, ENTER];
    const frames = keys.map((key) => {
      press(key);
      return inspector.render(width).map((line) => line.replace(CURSOR_MARKER, ""));
    });

    const written = frames.flat().join("\n");
    const details = ["argument", "result"];
    expect([...details, ...CONTROLS].filter((text) => written.includes(text))).toEqual(details);
    for (const frame of frames) {
      expect(frame.length).toBeLessThanOrEqual(height);
      for (const line of frame) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
    }
  });
});
