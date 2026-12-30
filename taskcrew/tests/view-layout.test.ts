import { describe, expect, it } from "vitest";
import { createInspector } from "../src/inspector.js";
import type { TaskView } from "../src/renderer.js";
import {
  ENTER,
  inspectTasks,
  progressOf,
  progressWhileRunning,
  taskSurfaces,
  toolEnd,
  toolStart,
} from "./support/activity.js";
import { KEYS, NOW, plain, taskView } from "./support/inspection.js";
import { boardRows, headerOf, taskBlocks } from "./support/layout.js";

const TAB = "\t";
const three = ["1", "2", "3"].map((id) => taskView({ id, title: `Check part ${id}`, startedAt: NOW - 5000 }));

const grepped = (isError = false) => [toolStart("a", "grep"), toolEnd("a", "grep", "", isError)];

describe.each(Object.entries(taskSurfaces))("the activity of a task on the %s", (_surface, show) => {
  const MARKED = /[▶✓✗] \w+/g;

  it.each<[activity: string, when: string, status: string, view: Partial<TaskView>, records: unknown[]]>([
    ["Waiting for a slot", "it is queued", "○ Queued", { status: "queued" }, []],
    ["Waiting for first activity", "it has only written text", "▶ Running", { output: "Let me look." }, []],
    ["▶ grep", "a tool runs", "▶ Running", {}, [toolStart("a", "grep")]],
    ["✓ grep", "its last tool has succeeded", "▶ Running", {}, grepped()],
    ["✗ grep", "its last tool has failed", "▶ Running", {}, grepped(true)],
    ["▶ find", "another tool has started since", "▶ Running", {}, [...grepped(), toolStart("b", "find")]],
    ["Finished", "it has completed", "✓ Completed", { status: "completed" }, grepped()],
    ["Model overloaded", "it has failed", "✗ Failed", { status: "failed", error: "Model\noverloaded" }, grepped()],
  ])("is %j once %s, apart from its status, in wide and narrow terminals", async (...testCase) => {
    const [activity, , status, overrides, records] = testCase;
    const progress = await progressWhileRunning(...records);
    const view = taskView({ id: "1", title: "Token expiry", ...progress, ...overrides });

    for (const width of [120, 60, 40]) {
      const blocks = taskBlocks(show([view], { width }));
      expect(blocks).toHaveLength(1);
      const shown = blocks[0]!.join("\n");
      expect(shown).toContain("#1");
      expect(shown).toContain(status);
      expect(shown).toMatch(width === 40 ? /Crew scout — Token e\w*…/ : /Crew scout — Token expiry/);
      const besidesStatus = shown.replace(status, "");
      expect(besidesStatus).toContain(activity);
      expect(besidesStatus.match(MARKED)).toEqual(activity.match(MARKED));
    }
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

  it("keeps the number and crew identity when only the status symbol fits", () => {
    const views = three.map((view) => ({ ...view, tools: [{ name: "grep", state: "running" as const }] }));
    const firstAt = (width: number) => taskBlocks(boardRows(views, { width, rows: 4 }))[0];

    expect(firstAt(34)).toEqual([expect.stringMatching(/^#3 ▶ Crew scout — Check p… +5s$/)]);
    expect(firstAt(40)).toEqual([expect.stringMatching(/^#3 ▶ Running +Crew scout — Ch… +5s$/)]);
  });

  it.each<[what: string, width: number, view: Partial<TaskView>, row: RegExp]>([
    [
      "cuts a long title before the time",
      60,
      { title: "Review the session handling" },
      /^#1 ▶ Running +Crew scout — Review the session han… +5s$/,
    ],
    ["does not repeat the number of an untitled task", 60, {}, /^#1 ▶ Running +Crew scout +5s$/],
    ["fits a short title beside the crew name", 41, { title: "Docs" }, /^#1 ▶ Running +Crew scout — Docs +5s$/],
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

  it("share the board row with activity until the layout narrows to identity and time", () => {
    const views = pair("Review", { tools: searching });

    expect(boardAt(80, views)).toEqual([
      expect.stringMatching(/^#2 ▶ Running +Crew scout — Docs +▶ grep +6 calls +17s$/),
      expect.stringMatching(/^#1 ▶ Running +Crew scout — Review +▶ grep +6 calls +17s$/),
    ]);
    expect(boardAt(79, views)).toEqual([
      expect.stringMatching(/^#2 ▶ Running +Crew scout — Docs +17s$/),
      expect.stringMatching(/^#1 ▶ Running +Crew scout — Review +17s$/),
    ]);
  });

  it("stay in the list next to a short activity", () => {
    const views = pair("Review settings", { tools: searching, toolCount: 12 });
    const rows = inspectTasks(views, { width: 84, height: 8 }).press("l").split("\n");

    expect(taskBlocks(rows).flat()).toEqual([
      expect.stringMatching(/^  #2 +▶ Running +Crew scout — Docs +▶ grep +12 calls +17s$/),
      expect.stringMatching(/^› #1 +▶ Running +Crew scout — Review settings +▶ grep +12 calls +17s$/),
    ]);
  });

  it("stay where they are when the tool ends, like the rest of the row", async () => {
    const running = pair("Review auth", progressOf(toolStart("a", "grep")));
    const ended = pair("Review auth", await progressWhileRunning(...grepped()));

    for (let width = 37; width <= 110; width++) {
      const rows = boardAt(width, running);
      expect(rows).toHaveLength(2);
      if (width >= 79) {
        expect(rows[0]).toMatch(/^#2 ▶ Running +Crew scout — Docs +▶ grep +1 call +17s$/);
        expect(rows[1]).toMatch(/^#1 ▶ Running +Crew scout — Review auth +▶ grep +1 call +17s$/);
      }
      for (const row of rows) expect(row).toHaveLength(width);
      expect(boardAt(width, ended)).toEqual(rows.map((row) => row.replace("▶ g", "✓ g")));
    }
  });
});

describe("the inspector of a task", () => {
  it("has the counts of unlisted actions below a heading that is too narrow for them", () => {
    const tools = Array.from({ length: 50 }, () => ({ name: "read", state: "done" as const }));

    const { screen } = inspectTasks([taskView({ tools, toolCount: 128 })], { width: 40 });

    expect(screen()).toMatch(/^RECENT ACTIVITY 4 of 128 ─+\n78 unavailable · H 46 earlier ▾ *$/m);
    const tiny = inspectTasks([taskView({ tools, toolCount: 128 })], { width: 20 });
    expect(tiny.screen()).toMatch(/^RECENT ACTIVITY\n4 of 128\n78 unavailable · H\n46 earlier ▾ *$/m);
  });

  it("names all keys in a short view if they fit on its only line for them, those of a narrow view first", () => {
    const lastRowAt = (width: number, ...keys: string[]) =>
      inspectTasks(three, { width, height: 8 })
        .press(...keys)
        .split("\n")
        .at(-1);
    const few = "↑↓ Select · Enter Details · Esc Back";
    const all = `${few} · ←/→ Switch task · H History · P Instructions · PgUp/PgDn Scroll · L List`;

    expect(lastRowAt(all.length)).toBe(all);
    expect(lastRowAt(all.length - 1)).toBe(few);
    expect(lastRowAt(100, "l")).toBe(
      "↑↓ Select · Enter Inspect · Esc Back · Tab Run/Session · F Filter · PgUp/PgDn Scroll",
    );
  });

  it.each([1, 2, 3])("takes every key with only %i rows, and shows the selected call once it has more", (rows) => {
    const tools = Array.from({ length: 8 }, (_, index) => ({
      name: "read",
      label: `Read part-${index + 1}.ts`,
      state: "done" as const,
    }));
    let height = rows;
    const inspector = createInspector({ now: () => NOW, height: () => height, onClose: () => {} });
    inspector.update(taskView({ tools, output: "one\ntwo" }));
    const press = (...keys: string[]) => {
      keys.forEach((key) => inspector.handleInput(key));
      return plain(inspector.render(80));
    };

    for (const key of [KEYS.up, "h", KEYS.up, KEYS.pageUp, KEYS.pageDown, ENTER, KEYS.up, ENTER, KEYS.down, "p", "p"]) {
      expect(press(key).split("\n")).toHaveLength(rows);
    }
    height = 24;

    expect(press()).toMatch(/^› 6\. .*part-6/m);
  });

  it("says in the details of a running action that it has no result yet", () => {
    const tools = [{ name: "bash", args: "command: npm test", state: "running" as const }];

    expect(inspectTasks([taskView({ tools })]).press(ENTER)).toContain("Still running. No result yet.");
  });

  it.each(["done", "failed", "unfinished"] as const)("shows no time for a %s action without a known end", (state) => {
    const tools = [{ name: "deploy", state, startedAt: NOW - 4000 }];

    expect(inspectTasks([taskView({ tools })]).screen()).toMatch(/^› 1\. ▸ . deploy *$/m);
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
