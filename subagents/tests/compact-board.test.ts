import type { Theme } from "@earendil-works/pi-coding-agent";
import { CURSOR_MARKER, Text, truncateToWidth, visibleWidth, type Component, type TUI } from "@earendil-works/pi-tui";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createLiveArea, renderLive, type TaskStatus, type TaskView } from "../src/renderer.js";
import type { Progress } from "../src/types.js";
import {
  ENTER,
  inspectFirstTask,
  inspectTasks,
  plainTheme,
  progressOf,
  reportedProgress,
  toolEnd,
  toolStart,
} from "./support/activity.js";
import { failed } from "./support/delegation.js";
import { LARGE, openPiRunning, rowsOf, scout, SMALL, type Pi } from "./support/display.js";
import { KEYS, NOW, plain, taskView } from "./support/inspection.js";

vi.mock("../src/runner.js");

const read = (id: string, path = "/work/session.ts") => [toolStart(id, "read", { path }), toolEnd(id, "read", "text")];
const sixReads = () => Array.from({ length: 6 }, (_, index) => read(`call-${index}`, `/work/part-${index}.ts`)).flat();
const callCount = (count: number) => new RegExp(`\\b${count} (?:tool )?(?:calls?|tools?)\\b`);

function board(views: TaskView[], options: Partial<Parameters<typeof renderLive>[1]> = {}) {
  const { width = 100 } = options;
  const rows = renderLive(views, { now: NOW, rows: 10, width, ...options });
  return plain(rows.map((row) => truncateToWidth(row, width, ""))).split("\n");
}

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
const COUNTS = ["1 running", "1 queued", "1 failed", "2 completed", "1 cancelled"];

const titlesOf = (tasks: readonly TaskView[]) => tasks.map(({ title }) => title!);
const titlesIn = (rows: string[], tasks = views) =>
  rows.flatMap((row) => titlesOf(tasks).filter((title) => row.includes(title)));

describe("the compact board", () => {
  it("starts with the counts and the way to inspect, then lists only the active and failed tasks", () => {
    const [header, ...rows] = board(views);

    for (const text of [...COUNTS, "/subagents"]) expect(header).toContain(text);
    expect(rows).toHaveLength(3);
    expect(titlesIn(rows).toSorted()).toEqual(titlesOf(active).toSorted());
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

    expect(shown).toHaveLength(1);
    for (const text of ["2 completed", "1 cancelled", "/subagents"]) expect(shown[0]).toContain(text);
  });

  it("counts every task in its header when there is no room to list them", () => {
    for (const rows of [1, 2, 3]) {
      const shown = board(views, { rows });
      expect(shown.length).toBeLessThanOrEqual(rows);
      for (const text of COUNTS) expect(shown[0]).toContain(text);
    }
  });

  it("keeps the counts, the command and the status of each task in 40 columns", () => {
    const [header, ...rows] = board([running, failure], { width: 40 });

    for (const text of ["1 running", "1 failed", "/subagents"]) expect(header).toContain(text);
    expect(rows).toContainEqual(expect.stringMatching(/▶.*running/));
    expect(rows).toContainEqual(expect.stringMatching(/✗.*failed/));
  });
});

describe("the choices for the board", () => {
  it("include a full mode, which lists every status, active and failed tasks first", () => {
    const [header, ...rows] = board(views, { mode: "full" });

    for (const text of COUNTS) expect(header).toContain(text);
    const listed = titlesIn(rows);
    expect(listed.slice(0, 3).toSorted()).toEqual(titlesOf(active).toSorted());
    expect(listed.slice(3).toSorted()).toEqual(titlesOf(inactive).toSorted());
  });

  it.each([
    ["compact", active],
    ["full", views],
  ] as const)("include the newest tasks first in %s mode", (mode, listed) => {
    const [, ...rows] = board(views, { mode, order: "newest" });

    expect(titlesIn(rows)).toEqual(titlesOf(listed.toReversed()));
  });

  const parts = Array.from({ length: 12 }, (_, index) =>
    taskView({ id: `${index + 10}`, title: `Part ${String.fromCharCode(65 + index)}` }),
  );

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
      expect(shown).toHaveLength(maxRows + 2);
      expect(board(parts.slice(0, maxRows), { rows: 20, maxRows })).toHaveLength(maxRows + 1);
    },
  );

  it("never make the board higher than the room there is", () => {
    const shown = board(parts, { rows: 4, maxRows: 8 });

    expect(shown.length).toBeLessThanOrEqual(4);
    expect(listedNextToCount(shown)).toBeGreaterThan(0);
  });

  /** The live area as it is without any choices, in a terminal where other components take some of the lines. */
  function liveArea(lines: number, otherLines = 0) {
    const children: Component[] = [new Text("", 0, 0)];
    const tui = { children, terminal: { columns: 100, rows: lines }, requestRender: () => undefined };
    const area = createLiveArea(tui as unknown as TUI, plainTheme as Theme, () => parts);
    onTestFinished(() => area.dispose());
    children.push(area, new Text(Array<string>(otherLines).fill("other").join("\n"), 0, 0));
    return plain(area.render(100)).split("\n");
  }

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
    const shown = liveArea(lines);

    expect(listedNextToCount(shown)).toBe(expected);
    expect(shown).toHaveLength(expected + 2);
  });

  it("list fewer tasks automatically when the editor leaves less room", () => {
    const shown = liveArea(40, 33);

    expect(shown.length).toBeLessThanOrEqual(7);
    expect(shown[0]).toContain("12 running");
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

/** The color in effect where the text was last written. */
function colorOf(text: string, written: string): string | undefined {
  const codes = written.slice(0, Math.max(0, written.lastIndexOf(text))).matchAll(/\x1b\[([\d;]*)m/g);
  let color: string | undefined;
  for (const [, code = ""] of codes) {
    if (/^(?:0|39)?$/.test(code)) color = undefined;
    else if (/^(?:3[0-7]|9[0-7]|38;.+)$/.test(code)) color = code;
  }
  return color;
}

const statusColor = (status: Shown, written: string) => colorOf(SYMBOLS[status], written) ?? colorOf(status, written);

describe("status cues in Pi", { timeout: 20_000 }, () => {
  async function openWithFailure() {
    const pi = await openPiRunning(calls);
    pi.theme("dark");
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
    expect(pi.screen()).toContain(status);
  }

  it.each<[string, (pi: Pi) => unknown, RegExp]>([
    // Pi's footer shows a temporary directory whose name starts with "subagents-".
    ["on the board", () => undefined, /\/subagents(?!-)/],
    ["in the list", (pi) => pi.command("/subagents"), /\bEsc Back\b/],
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
    const runningDark = statusColor("running", await writtenBy(pi, () => pi.press(KEYS.right)));
    expectCue(pi, "running");
    const failedDark = statusColor("failed", await writtenBy(pi, () => pi.press(KEYS.left)));
    expectCue(pi, "failed");
    const failedLight = statusColor("failed", await writtenBy(pi, () => pi.theme("light")));

    const colors = [failedDark, runningDark, failedLight];
    expect(colors).not.toContain(undefined);
    expect(new Set(colors).size).toBe(3);

    await writtenBy(pi, () => pi.resize(SMALL));
    expectCue(pi, "failed");
    pi.press(KEYS.right);
    await pi.settle();
    expectCue(pi, "running");
  });

  it.each([LARGE, SMALL])("keep the scrollback as activity comes and goes at $columns×$rows", async (size) => {
    const pi = await openPiRunning(calls, { size });
    pi.hideSpinner();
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
  expect(press("p", KEYS.right)).toContain("#2");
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
