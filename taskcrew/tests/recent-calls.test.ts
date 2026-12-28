import { describe, expect, it } from "vitest";
import type { TaskView } from "../src/renderer.js";
import { ENTER, inspectTasks } from "./support/activity.js";
import { KEYS, taskView } from "./support/inspection.js";

const withCalls = (count: number, view: Partial<TaskView> = {}) =>
  taskView({
    title: "Token expiry",
    tools: Array.from({ length: count }, (_, index) => ({ name: `tool${index + 1}`, state: "done" as const })),
    ...view,
  });
const lines = (count: number) => Array.from({ length: count }, (_, index) => `note-${index + 1}`).join("\n");
const toolsIn = (screen: string) => screen.match(/tool\d+/g) ?? [];
const selectedIn = (screen: string) => screen.match(/^› +\d+\. [▸▾] ✓ (tool\d+)/m)?.[1];

describe("the recent calls", () => {
  it.each([
    [64, 14, ""],
    [64, 14, "note-1"],
    [80, 16, ""],
    [80, 16, lines(3)],
    [40, 6, ""],
  ])("are all shown at %i×%i while the output %j leaves room for them", (width, height, output) => {
    const shown = inspectTasks([withCalls(6, { output })], { width, height }).screen();

    expect(toolsIn(shown)).toEqual(["tool3", "tool4", "tool5", "tool6"]);
    for (const note of output.split("\n")) expect(shown).toContain(note);
  });

  it("make way for a long output, of which the latest rows stay in sight", () => {
    const { inspector, screen } = inspectTasks([withCalls(6)], { width: 64, height: 14 });

    inspector.update(withCalls(6, { output: lines(30) }));

    expect(selectedIn(screen())).toBe("tool6");
    for (const note of lines(30).split("\n").slice(-5)) expect(screen()).toContain(note);
  });
});

describe("a task without any call that can be inspected", () => {
  it.each([
    ["no output", ""],
    ["a long output", lines(50)],
  ])("shows how many calls it made and that they are unavailable, next to %s", (_what, output) => {
    const view = withCalls(0, { status: "cancelled", toolCount: 1, output });
    const { screen, press } = inspectTasks([view], { width: 80, height: 20 });
    const before = screen();

    expect(before).toMatch(/^RECENT ACTIVITY +0 of 1 ─+ .*\b1 unavailable\b/m);
    expect(press("h", ENTER, KEYS.up, KEYS.down)).toBe(before);
  });

  it("shows no count if it made none", () => {
    expect(inspectTasks([withCalls(0)]).screen()).not.toMatch(/\b0 (?:of|calls?)\b|\bunavailable\b/);
  });
});

describe("the full history that was opened next to the details of a call", () => {
  const inspect = () => inspectTasks([withCalls(20, { output: lines(30) })], { width: 80, height: 20 });

  it.each([
    ["Escape", KEYS.escape],
    ["Enter", ENTER],
  ])("has the selected call in sight once %s closes the details", (_name, key) => {
    expect(selectedIn(inspect().press(ENTER, "h", key))).toBe("tool20");
  });

  it("follows a selection that moved while the details were open", () => {
    const up = Array<string>(17).fill(KEYS.up);

    expect(selectedIn(inspect().press(ENTER, "h", ...up, KEYS.escape))).toBe("tool3");
  });

  it("keeps its position while the details of a call in sight are opened and closed", () => {
    const { press } = inspect();
    const history = press("h", KEYS.up, KEYS.up);

    press(ENTER);

    expect(press(KEYS.escape)).toBe(history);
  });
});
