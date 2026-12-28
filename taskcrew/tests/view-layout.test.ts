import { describe, expect, it } from "vitest";
import { createInspector } from "../src/inspector.js";
import type { TaskView } from "../src/renderer.js";
import { ENTER, inspectTasks } from "./support/activity.js";
import { KEYS, NOW, plain, taskView } from "./support/inspection.js";
import { boardRows, headerOf, taskBlocks } from "./support/layout.js";

const TAB = "\t";
const three = ["1", "2", "3"].map((id) => taskView({ id, title: `Check part ${id}`, startedAt: NOW - 5000 }));

describe("the activity of a task without a running tool", () => {
  it.each<[string, Partial<TaskView>]>([
    ["Waiting for a slot", { status: "queued" }],
    ["Finished", { status: "completed" }],
    ["Model overloaded", { status: "failed", error: "Model\noverloaded" }],
  ])("is %j", (activity, view) => {
    expect(taskBlocks(boardRows([taskView(view)], { mode: "full" }))[0]![0]).toContain(activity);
  });
});

describe("the board with little room", () => {
  it("leaves out how many tasks it does not list rather than cut that number", () => {
    const statuses = ["running", "failed", "queued", "completed", "cancelled"] as const;
    const views = statuses.flatMap((status) =>
      Array.from({ length: 12 }, (_, index) => taskView({ id: `${status}-${index}`, status })),
    );

    expect(headerOf(boardRows(views, { width: 22, rows: 1 }))).toBe("▶12 ✗12 ○12 ✓12 ⊘12");
    expect(headerOf(boardRows(views, { width: 23, rows: 1 }))).toBe("▶12 ✗12 ○12 ✓12 ⊘12 +36");
  });

  it("gives the title the room in which the activity would say nothing", () => {
    const views = three.map((view) => ({ ...view, tools: [{ name: "grep", state: "running" as const }] }));
    const firstAt = (width: number) => taskBlocks(boardRows(views, { width, rows: 4 }))[0];

    expect(firstAt(34)).toEqual([expect.stringMatching(/^▶ Running +Check part 3 +5s$/)]);
    expect(firstAt(40)).toEqual([expect.stringMatching(/ grep +5s$/)]);
  });

  it.each<[what: string, width: number, view: Partial<TaskView>, row: RegExp]>([
    ["leaves out the calls next to a long title", 60, { title: "Review the session handling" }, /… Run tests +5s$/],
    ["does not cut the number of an untitled task", 60, {}, /^▶ Running +scout #1 Run tests +6 calls +5s$/],
    ["has the calls without the activity if only they fit", 36, { title: "Docs" }, /^▶ Running +Docs +6 calls +5s$/],
  ])("%s", (_what, width, view, row) => {
    const tools = [{ name: "bash", state: "running" as const, label: "Run tests" }];
    const task = taskView({ id: "1", startedAt: NOW - 5000, tools, toolCount: 6, ...view });

    expect(taskBlocks(boardRows([task], { width, rows: 2 }))).toEqual([[expect.stringMatching(row)]]);
  });
});

describe("the calls in the only row of each task", () => {
  const searching = [{ name: "grep", state: "running" as const }];
  const pair = (title: string, view: Partial<TaskView>) =>
    [title, "Docs"].map((name, index) =>
      taskView({ id: `${index + 1}`, title: name, startedAt: NOW - 17_000, toolCount: 6, ...view }),
    );
  const boardAt = (width: number, views: TaskView[]) => taskBlocks(boardRows(views, { width, rows: 3 })).flat();

  it("stay on the board next to a short activity as long as everything fits", () => {
    const views = pair("Review", { tools: searching });

    expect(boardAt(40, views)).toEqual([
      "▶ Running    Docs   grep 6 calls     17s",
      "▶ Running    Review grep 6 calls     17s",
    ]);
    expect(boardAt(39, views)).toEqual([
      "▶ Running    Docs   grep            17s",
      "▶ Running    Review grep            17s",
    ]);
  });

  it("stay in the list next to a short activity", () => {
    const views = pair("Review settings", { tools: searching, toolCount: 12 });
    const rows = inspectTasks(views, { width: 60, height: 8 }).press("l").split("\n");

    expect(taskBlocks(rows).flat()).toEqual([
      expect.stringMatching(/#2 +▶ Running +Docs +grep +12 calls +17s$/),
      expect.stringMatching(/#1 +▶ Running +Review settings grep +12 calls +17s$/),
    ]);
  });

  it("need no room for an activity between tools, and leave the time at the end of the row", () => {
    for (let width = 37; width < 60; width++) {
      for (const row of boardAt(width, pair("Review auth", {}))) {
        expect(row).toHaveLength(width);
        expect(row).toMatch(width < 40 ? /(?:Docs|Rev.*) +17s$/ : /(?:Docs|Review a.*) +6 calls +17s$/);
      }
    }
  });
});

describe("the inspector of a task", () => {
  it("has the counts of unlisted actions below a heading that is too narrow for them", () => {
    const tools = Array.from({ length: 50 }, () => ({ name: "read", state: "done" as const }));

    const { screen } = inspectTasks([taskView({ tools, toolCount: 128 })], { width: 40 });

    expect(screen()).toMatch(/^RECENT ACTIVITY 4 of 128 ─+\n78 unavailable · H 46 earlier ▾ *$/m);
  });

  it("says in the details of a running action that it has no result yet", () => {
    const tools = [{ name: "bash", args: "command: npm test", state: "running" as const }];

    expect(inspectTasks([taskView({ tools })]).press(ENTER)).toContain("Still running. No result yet.");
  });

  it("says where Escape leads if there is room", () => {
    expect(inspectTasks(three).screen()).toContain("← Conversation");
    expect(inspectTasks(three).press("l", ENTER)).toContain("← Task list");
    expect(inspectTasks(three, { height: 16 }).screen()).not.toContain("← Conversation");
  });

  it("gives up the position and then the time of a small header before most of a long title", () => {
    const view = taskView({ id: "12", title: "Review the session handling", startedAt: NOW - 65_000 });
    const headerAt = (width: number) => inspectTasks([view], { width, height: 8 }).screen().split("\n")[0];

    expect(headerAt(50)).toMatch(/^Review the.*… +▶ Running · 1m 5s · 1 of 1 · #12$/);
    expect(headerAt(38)).toMatch(/^Review .*… +▶ Running · 1m 5s · #12$/);
    expect(headerAt(28)).toMatch(/^Review.*… +▶ Running · #12$/);
  });

  it.each([60, 38, 28])("has its position and number once in a small view of %i columns", (width) => {
    const title = "Review the session handling";
    const view = taskView({ id: "12", title, model: "acme/fast", startedAt: NOW - 65_000 });
    const screen = inspectTasks([view], { width, height: 11 }).screen();

    for (const text of [/\b1 of 1\b/g, /#12\b/g]) expect(screen.match(text)).toHaveLength(1);
  });

  it("has the output right below the metadata in a small view", () => {
    const usage = { input: 6500, output: 420, cacheRead: 0, cacheWrite: 0, cost: 0.0256, turns: 1 };
    const metadata = { agent: "reviewer", model: "acme/fast", thinkingLevel: "high" as const, usage };
    const view = taskView({ id: "6", title: "Review errors", ...metadata, output: "one\ntwo\nthree\nfour" });

    expect(inspectTasks([view], { width: 60, height: 8 }).screen().split("\n")).toEqual([
      expect.stringMatching(/^Review errors +▶ Running · 1 of 1 · #6$/),
      "reviewer · acme/fast · thinking high · ↑6.5k ↓420 $0.0256",
      expect.stringMatching(/^LATEST AGENT MESSAGE ─+$/),
      ...["one", "two", "three", "four"],
      "↑↓ Select · Enter Details · Esc Back",
    ]);
  });

  it("stays where it was scrolled to when a longer time takes the room of the position in a small header", () => {
    const output = Array.from({ length: 10 }, (_, index) => `row-${index}`).join("\n");
    const view = taskView({ id: "12", title: "Review auth", output, startedAt: NOW - 5000 });
    const { inspector, press, screen } = inspectTasks([view], { width: 40, height: 8 });
    const [header, ...body] = press(KEYS.pageUp).split("\n");
    expect(header).toContain("1 of 1");

    inspector.update({ ...view, startedAt: NOW - 65_000 });

    const [laterHeader, ...laterBody] = screen().split("\n");
    expect(laterHeader).not.toContain("1 of 1");
    expect(laterBody).toEqual(body);
    expect(press(KEYS.pageUp, KEYS.pageUp)).toMatch(/\bTask 1 of 1$/m);
  });
});

describe("the list of tasks", () => {
  it("says whether it has tasks of earlier runs", () => {
    const inspector = createInspector({ now: () => NOW, height: 24, onClose: () => {}, currentRun: () => ["3"] });
    three.forEach((view) => inspector.update(view));
    inspector.openList();

    expect(plain(inspector.render(100))).toMatch(/Newest first +This run only/);
    inspector.handleInput(TAB);
    expect(plain(inspector.render(100))).toMatch(/Newest first +Includes 2 from earlier runs/);
  });

  it("keeps the task selected while the filter matches none", () => {
    const { press } = inspectTasks(three);
    expect(press("l")).toMatch(/^› #1 /m);

    expect(press("f", "f")).toContain("No tasks to list here.");
    expect(press("f", "f", "f", "f")).toMatch(/^› #1 /m);
  });

  it("has its scope, filter and position in one line in a small terminal", () => {
    const { press } = inspectTasks(three, { width: 40, height: 8 });

    expect(press("l")).toMatch(/^TASKCREW +Session · All +3 of 3\n/);
    expect(press(TAB, "f")).toMatch(/^TASKCREW +Current run · Running +0 of 0\n/);
  });
});
