import { expect, it } from "vitest";
import { createInspector } from "../src/inspector.js";
import type { TaskStatus } from "../src/renderer.js";
import { ENTER, inspectTasks, progressOf, toolEnd, toolStart } from "./support/activity.js";
import { KEYS, NOW, plain, taskView } from "./support/inspection.js";
import { namingTheme, styleOf } from "./support/layout.js";

const TAB = "\t";
const TITLES = ["Broken links", "Token expiry", "Stale entries"];
const numbersIn = (screen: string) => screen.match(/#\d+/g) ?? [];
const selectedIn = (screen: string) => screen.split("\n").find((row) => row.startsWith("› "));

function openRun(run: string[]) {
  const inspector = createInspector({
    now: () => NOW,
    height: 24,
    onClose: () => undefined,
    currentRun: () => run,
    theme: namingTheme,
  });
  const update = (id: string, status: TaskStatus) =>
    inspector.update(taskView({ id, title: TITLES[Number(id) - 1] ?? "New task", status }));
  TITLES.forEach((_title, index) => update(`${index + 1}`, index === 0 ? "completed" : "running"));
  inspector.openList();
  const written = (...keys: string[]) => {
    keys.forEach((key) => inspector.handleInput(key));
    return inspector.render(100).join("\n");
  };
  return { update, written, press: (...keys: string[]) => plain([written(...keys)]) };
}

it("starts with the newest task of the current run", () => {
  const list = openRun(["2", "3"]).press();

  expect(numbersIn(list)).toEqual(["#3", "#2"]);
  expect(selectedIn(list)).toMatch(/^› #3 +▶ Running +Stale entries\b/);
});

it("starts with the whole session if the current run is not known", () => {
  expect(numbersIn(openRun([]).press())).toEqual(["#3", "#2", "#1"]);
});

it("has its name, the scopes and the statuses with their counts above the tasks", () => {
  const { press } = openRun(["2", "3"]);
  const aboveTasks = (list: string) => list.slice(0, list.indexOf("#3"));

  const run = aboveTasks(press());
  for (const text of ["TASKCREW", "Current run · 2", "Session · 3", "All 2", "Running 2"]) expect(run).toContain(text);
  expect(run).not.toContain("Completed");

  const session = aboveTasks(press(TAB));
  for (const text of ["Current run · 2", "Session · 3", "All 3", "Running 2", "Completed 1"]) {
    expect(session).toContain(text);
  }
});

it("still names a status that no task has while it is the filter", () => {
  expect(openRun(["2", "3"]).press("f", "f")).toContain("Queued 0");
});

it("says below the tasks which one of them is selected, and that the newest come first", () => {
  const { press } = openRun(["2", "3"]);

  expect(press()).toMatch(/#2 [^]*\b1 of 2 · Newest first\b/);
  expect(press(KEYS.down)).toContain("2 of 2 · Newest first");
  expect(press(TAB)).toContain("2 of 3 · Newest first");
});

it("highlights the scope, the filter and the task that are selected, and nothing else", () => {
  const { written } = openRun(["2", "3"]);
  const labels = ["Current run · 2", "Session · 3", "All 2", "Running 2", "Stale entries", "Token expiry"];
  const highlighted = (list: string) => labels.filter((label) => styleOf(label, list)?.background);

  expect(highlighted(written())).toEqual(["Current run · 2", "All 2", "Stale entries"]);
  expect(highlighted(written("f", KEYS.down))).toEqual(["Current run · 2", "Running 2", "Token expiry"]);
  expect(highlighted(written(TAB))).toEqual(["Session · 3", "Running 2", "Token expiry"]);
});

it("puts its name and the titles in bold", () => {
  const list = openRun(["2", "3"]).written();

  expect(styleOf("TASKCREW", list)).toMatchObject({ bold: true, color: "accent" });
  for (const title of ["Stale entries", "Token expiry"]) expect(styleOf(title, list)?.bold).toBe(true);
  expect(styleOf("scout", list)?.bold).toBe(false);
});

it("opens the inspector on the selected task, where the right arrow leads to older ones", () => {
  const { press } = openRun([]);

  expect(press(ENTER)).toContain("Task 1 of 3 · #3");
  expect(press(KEYS.left)).toContain("Task 1 of 3 · #3");
  expect(press(KEYS.right)).toContain("Task 2 of 3 · #2");
});

it("widens to the session and to every status once the inspector has gone on to a task it left out", () => {
  const { press } = openRun(["2", "3"]);
  expect(numbersIn(press("f"))).toEqual(["#3", "#2"]);

  const list = press(ENTER, KEYS.right, KEYS.right, KEYS.escape);

  expect(numbersIn(list)).toEqual(["#3", "#2", "#1"]);
  expect(selectedIn(list)).toContain("#1");
});

it.each<[change: string, run: string[], newer: string, leaveOut: (list: ReturnType<typeof openRun>) => string]>([
  [
    "the filter leaves out the queued one before it",
    ["2", "3"],
    "3",
    ({ update, press }) => {
      update("3", "queued");
      return press("f");
    },
  ],
  ["the current run leaves out the one before it", ["2", "4"], "4", ({ press }) => press(TAB, KEYS.up, TAB)],
  [
    "the one before it ends",
    ["2", "3", "4"],
    "4",
    ({ update, press }) => {
      press("f");
      update("3", "completed");
      return press();
    },
  ],
])("keeps the task selected that is highlighted once %s, even if a newer one starts", (...testCase) => {
  const [, run, newer, leaveOut] = testCase;
  const list = openRun(run);
  expect(selectedIn(leaveOut(list))).toContain("#2");

  list.update(newer, "running");

  expect(numbersIn(list.press())).toEqual([`#${newer}`, "#2"]);
  expect(selectedIn(list.press())).toContain("#2");
  expect(list.press(ENTER)).toMatch(/\bTask \d of \d · #2\b/);
});

it("says so when no task matches, and Enter then does nothing", () => {
  const { press } = openRun(["2", "3"]);

  const empty = press("f", "f");

  expect(empty).toContain("No tasks to list here.");
  expect(press(ENTER, KEYS.down)).toBe(empty);
  expect(numbersIn(press(TAB, "f"))).toEqual(["#1"]);
});

it("keeps the selected task in sight as the terminal shrinks", () => {
  let height = 40;
  const inspector = createInspector({ now: () => NOW, height: () => height, onClose: () => undefined });
  for (let id = 1; id <= 30; id++) inspector.update(taskView({ id: `${id}` }));
  inspector.openList();
  for (let count = 0; count < 24; count++) inspector.handleInput(KEYS.down);
  expect(selectedIn(plain(inspector.render(100)))).toContain("#6");

  for (const [rows, width] of [
    [8, 40],
    [30, 40],
    [40, 100],
  ] as const) {
    height = rows;
    expect(selectedIn(plain(inspector.render(width)))).toContain("#6");
  }
});

it("goes back to following the output after leaving the details of a call in a small terminal", () => {
  const output = Array.from({ length: 30 }, (_, index) => `note-${index}`).join("\n");
  const tools = progressOf(toolStart("a", "read", { path: "a.ts" }), toolEnd("a", "read", "RESULT")).tools;
  const { inspector, screen, press } = inspectTasks([taskView({ tools, output })], { height: 10, width: 40 });
  const before = screen();
  expect(before).toContain("note-29");
  expect(press(ENTER)).toContain("RESULT");

  expect(press(KEYS.escape)).toBe(before);
  inspector.update(taskView({ tools, output: `${output}\nnewest` }));

  expect(screen()).toContain("newest");
});

it("does not move the details that are being read as output arrives below them", () => {
  const { tools } = progressOf(toolStart("a", "read", { path: "a.ts" }), toolEnd("a", "read", "RESULT"));
  const { inspector, screen, press } = inspectTasks([taskView({ tools })], { height: 14, width: 80 });
  expect(press(ENTER)).toContain("RESULT");

  inspector.update(taskView({ tools, output: "note\n".repeat(50) }));

  expect(screen()).toContain("RESULT");
});
