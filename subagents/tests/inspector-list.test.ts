import { expect, it } from "vitest";
import { createInspector } from "../src/inspector.js";
import { ENTER, inspectTasks, progressOf, toolEnd, toolStart } from "./support/activity.js";
import { KEYS, NOW, plain, taskView } from "./support/inspection.js";

const TAB = "\t";
const numbersIn = (screen: string) => screen.match(/#\d+/g) ?? [];
const selectedIn = (screen: string) => screen.split("\n").find((row) => row.startsWith("› "));

function openRun(run: string[], ids = ["1", "2", "3"]) {
  const inspector = createInspector({ now: () => NOW, height: 24, onClose: () => undefined, currentRun: () => run });
  for (const id of ids) inspector.update(taskView({ id, status: id === "1" ? "completed" : "running" }));
  inspector.openList();
  return {
    inspector,
    press(...keys: string[]) {
      keys.forEach((key) => inspector.handleInput(key));
      return plain(inspector.render(100));
    },
  };
}

it("starts with the first task of the current run", () => {
  const list = openRun(["2", "3"]).press();

  expect(numbersIn(list)).toEqual(["#2", "#3"]);
  expect(selectedIn(list)).toContain("#2");
});

it("starts with the whole session if the current run is not known", () => {
  expect(numbersIn(openRun([]).press())).toEqual(["#1", "#2", "#3"]);
});

it("widens to the session and to every status once the inspector has gone on to a task it left out", () => {
  const { press } = openRun(["2", "3"]);
  expect(numbersIn(press("f"))).toEqual(["#2", "#3"]);

  const list = press(ENTER, KEYS.left, KEYS.escape);

  expect(numbersIn(list)).toEqual(["#1", "#2", "#3"]);
  expect(selectedIn(list)).toContain("#1");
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
  expect(selectedIn(plain(inspector.render(100)))).toContain("#25");

  height = 8;

  expect(selectedIn(plain(inspector.render(40)))).toContain("#25");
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
