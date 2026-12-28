import { describe, expect, it, vi } from "vitest";
import { createExecutionState } from "../src/execution-state.js";
import type { TaskStatus } from "../src/renderer.js";
import {
  ENTER,
  inspectTasks,
  progressOf,
  progressWhileRunning,
  reportedProgress,
  taskSurfaces,
  TO_FIRST_TASK,
  toolEnd,
  toolStart,
} from "./support/activity.js";
import { completed, textOf } from "./support/delegation.js";
import { openPiRunning, scout, type Pi } from "./support/display.js";
import {
  finalReviewReplies,
  KEYS,
  NOW,
  patient,
  runningReviews,
  SECRET_THOUGHT,
  taskView,
} from "./support/inspection.js";
import { taskBlocks } from "./support/layout.js";
import { parse, updatesReporting } from "./support/parse-events.js";
import { assistantEnd } from "./support/pi-events.js";

vi.mock("../src/runner.js");

const update = updatesReporting({});
const streamed = (delta: string) => update({ type: "text_delta", contentIndex: 0, delta });
const rows = (name: string, count: number) =>
  Array.from({ length: count }, (_, index) => `${name}-${String(index + 1).padStart(3, "0")}`);

const call = (number: number, id = `call-${number}`) => [
  toolStart(id, "read", { path: `/work/step-${number}.ts`, offset: 9000 + number }),
  toolEnd(id, "read", `result-${number}`),
];
const calls = (count: number, id?: string) => Array.from({ length: count }, (_, index) => call(index + 1, id)).flat();
/** All calls start before the first one ends. The last ones finish in reverse, and the first `running` go on. */
function finishedInReverse(count: number, running: number) {
  const all = Array.from({ length: count }, (_, index) => call(index + 1));
  const ends = all.slice(running).map(([, end]) => end);
  return [...all.map(([start]) => start), ...ends.toReversed()];
}
const viewOf = (records: unknown[], id = "1") => taskView({ id, task: "Original wording", ...progressOf(...records) });
const inspectCalls = (count: number) => inspectTasks([viewOf(calls(count))]);

const matches = (text: string, pattern: RegExp) => [...new Set(text.match(pattern) ?? [])];
const stepsIn = (screen: string) => matches(screen, /step-\d+/g);
const resultsIn = (screen: string) => matches(screen, /result-\d+/g);
const numbersIn = (screen: string) => matches(screen, /#\d+/g);
const resultOf = (step: string) => step.replace("step", "result");
const times = (count: number, key: string) => Array<string>(count).fill(key);
const toLastAction = times(10, KEYS.down);

describe("the actions of a task", () => {
  it("are the four latest ones, with the total and a count of those before them, without arguments or results", () => {
    const shown = inspectCalls(6).screen();

    expect(stepsIn(shown).toSorted()).toEqual(["step-3", "step-4", "step-5", "step-6"]);
    expect(shown).toMatch(/\b2 earlier\b/);
    expect(shown).toMatch(/\bof 6\b|\b6 (?:total|(?:tool )?calls|actions)\b/);
    expect(shown).not.toMatch(/result-|900\d/);
  });

  it("have no count of earlier ones when there are only four", () => {
    const shown = inspectCalls(4).screen();

    expect(stepsIn(shown)).toHaveLength(4);
    expect(shown).not.toMatch(/\d earlier/);
  });

  it.each(["h", "H"])("are all shown after %s, until it is pressed again", (key) => {
    const { screen, press } = inspectCalls(6);
    const recent = screen();

    const all = press(key);

    expect(stepsIn(all)).toHaveLength(6);
    expect(all).not.toMatch(/\d earlier/);
    expect(press(key)).toBe(recent);
  });

  it("before the latest 50 count towards the total, but are said to be unavailable", async () => {
    const { screen, press } = inspectTasks([taskView(await reportedProgress(...calls(128)))]);
    const recent = screen();
    expect(stepsIn(recent).toSorted()).toEqual(["step-125", "step-126", "step-127", "step-128"]);
    for (const count of [/\b128\b/, /\b46 earlier\b/, /\b78\b.*\bunavailable\b/]) expect(recent).toMatch(count);

    const walk = [...times(60, KEYS.down), ...times(60, KEYS.up)];
    const all = [press("h"), ...walk.map((key) => press(key))].join("\n");

    const available = Array.from({ length: 50 }, (_, index) => `step-${79 + index}`);
    expect(new Set(stepsIn(all))).toEqual(new Set(available));
    expect(all).toMatch(/\b78\b.*\bunavailable\b/);
    expect(all).not.toContain("46 earlier");
  });

  it("are selected with the up and down arrows, and Enter toggles the details of the selected one", () => {
    const { screen, press } = inspectCalls(6);
    const steps = stepsIn(screen());
    expect(steps).toHaveLength(4);
    const [secondLast, last] = steps.slice(-2) as [string, string];
    const collapsed = press(...toLastAction);

    const opened = press(ENTER);
    expect(resultsIn(opened)).toEqual([resultOf(last)]);
    expect(matches(opened, /900\d/g)).toEqual([last.replace("step-", "900")]);
    expect(press(ENTER)).toBe(collapsed);

    expect(resultsIn(press(KEYS.up, ENTER))).toEqual([resultOf(secondLast)]);
    expect(resultsIn(press(ENTER, KEYS.down, ENTER))).toEqual([resultOf(last)]);
  });

  it("keep their details open independently of each other and of the full history", () => {
    const { screen, press } = inspectCalls(6);
    const both = stepsIn(screen()).slice(-2).map(resultOf);
    expect(both).toHaveLength(2);

    expect(resultsIn(press(...toLastAction, ENTER, KEYS.up, ENTER)).toSorted()).toEqual(both.toSorted());
    expect(resultsIn(press("h")).toSorted()).toEqual(both.toSorted());
    expect(resultsIn(press("h", ENTER))).toEqual([both[1]]);
  });

  it("keep their own details open as more actions arrive", () => {
    const { inspector, screen, press } = inspectCalls(5);
    const opened = resultsIn(press("h", ...toLastAction, ENTER));
    expect(opened).toHaveLength(1);

    inspector.update(viewOf(calls(6)));

    expect(resultsIn(screen())).toEqual(opened);
  });

  it("open one at a time when the provider gave all of them the same ID", () => {
    const { press } = inspectTasks([viewOf(calls(4, "shared"))]);

    expect(resultsIn(press(...toLastAction, ENTER))).toHaveLength(1);
  });

  it("show the arguments of a running call and the error of a failed one", () => {
    const failing = [toolStart("call-1", "read", { path: "/work/a.ts" }), toolEnd("call-1", "read", "No access", true)];
    const running = toolStart("call-1", "grep", { pattern: "FIXME" });

    expect(inspectTasks([viewOf(failing)]).press(ENTER)).toContain("No access");
    expect(inspectTasks([viewOf([running])]).press(ENTER)).toContain("FIXME");
  });

  it("never come with private reasoning or system instructions, whatever is expanded", () => {
    const thinking = { type: "thinking", thinking: SECRET_THOUGHT };
    const { press } = inspectTasks([
      viewOf([
        { type: "message_end", message: { role: "system", content: "SYSTEM-RULES" } },
        update({ type: "thinking_delta", contentIndex: 0, delta: SECRET_THOUGHT }),
        assistantEnd("", { content: [thinking, { type: "text", text: "Visible notes" }], stopReason: "toolUse" }),
        ...calls(6),
      ]),
    ]);

    const expanded = press("h", ...toLastAction, ENTER);
    expect(expanded).toContain("Visible notes");
    expect(resultsIn(expanded)).toHaveLength(1);
    for (const screen of [expanded, press("p")]) expect(screen).not.toMatch(/PRIVATE-THOUGHT|SYSTEM-RULES/);
  });
});

describe("the actions of a task that runs many at once", () => {
  it.each([
    { running: 100, older: 50, unavailable: 0 },
    { running: 51, older: 50, unavailable: 0 },
    { running: 50, older: 50, unavailable: 0 },
    { running: 49, older: 49, unavailable: 1 },
    { running: 1, older: 1, unavailable: 49 },
    { running: 0, older: 0, unavailable: 50 },
  ])("are the latest 50 of 100 and $older older ones while $running run", ({ running, older, unavailable }) => {
    const { screen, press } = inspectTasks([viewOf(finishedInReverse(100, running))], { height: 200 });
    const all = Array.from({ length: 100 }, (_, index) => `step-${index + 1}`);
    const unavailableIn = (shown: string) => Number(shown.match(/(\d+) unavailable/)?.[1] ?? 0);

    const recent = screen();
    expect(recent.match(/step-\d+/g)).toEqual(all.slice(-4));
    expect(recent).toContain("4 of 100");
    expect(recent).toContain(`${46 + older} earlier`);
    expect(unavailableIn(recent)).toBe(unavailable);

    const log = press("h");
    expect(log.match(/step-\d+/g)).toEqual([...all.slice(0, older), ...all.slice(50)]);
    expect(log).toContain(`${50 + older} of 100`);
    expect(unavailableIn(log)).toBe(unavailable);
  });

  it("keep their selection, open details, scroll position and times as older ones finish", () => {
    const records = finishedInReverse(100, 0);
    const state = createExecutionState();
    const output = rows("note", 100).join("\n");
    const view = () => taskView({ tools: state.tools(), toolCount: state.toolCount(), output });
    state.apply(parse(...records.slice(0, 100)), NOW - 60_000);
    state.apply(parse(...records.slice(100, 150)), NOW - 30_000);
    const { inspector, screen, press } = inspectTasks([view()], { height: 30 });
    // The heading counts the calls that are available, which become fewer.
    const shown = () => screen().replace(/^RECENT ACTIVITY.*$/m, "");
    press(...toLastAction, KEYS.up, KEYS.up, ENTER, KEYS.pageUp);
    const before = shown();
    expect(before).toMatch(/^› +98\. ▾ ✓ Read step-98\.ts +30s *\n[^]*result-98/m);
    expect(before).not.toContain("note-100");

    for (const end of records.slice(150)) {
      state.apply(parse(end), NOW - 10_000);
      inspector.update(view());
      expect(shown()).toBe(before);
    }
  });

  it("are all counted once, with the older running ones on the board, also after a cancellation", async () => {
    const pi = await openPiRunning([scout("Review auth")]);
    pi.runs[0]!.options.onProgress!(progressOf(...finishedInReverse(51, 2)));
    await pi.settle();
    expect((await pi.panes()).live).toMatch(/ ▶ Read step-1\.ts, .* 51 calls /);

    const running = await openCommand(pi);
    expect(running).toMatch(/4 of 51 .*\b47 earlier\b/);
    expect(running).not.toContain("unavailable");

    await pi.finish("Review auth", { status: "cancelled", usage: completed("").usage });
    await pi.settle();
    expect(pi.screen()).toMatch(/4 of 51 .*\b2 unavailable\b.*\b45 earlier\b/);
    expect(pi.screen()).toContain("✓ Read step-51.ts");
  }, 20_000);
});

describe.each(Object.entries(taskSurfaces))("the activity between calls on the %s", (_surface, show) => {
  const sharingId = [1, 2].map((number) => call(number, "shared"));
  const atOnce = [...sharingId.map(([start]) => start), ...sharingId.map(([, end]) => end)];

  it.each([
    ["even if it started first", finishedInReverse(3, 0), /✓ Read step-1\.ts +3 calls$/],
    ["even if the inspector no longer has it", finishedInReverse(100, 0), /✓ Read step-1\.ts +100 calls$/],
    ["without its file if its ID leaves open which one it is", atOnce, /✓ read +2 calls$/],
  ])("is the action that ended last, %s", async (_even, records, activity) => {
    const view = taskView({ id: "1", title: "Token expiry", ...(await progressWhileRunning(...records)) });

    expect(taskBlocks(show([view], { width: 120 }))).toEqual([[expect.stringMatching(activity)]]);
  });
});

it("the inspector still shows the newest of 100 actions in their order after the first one has ended last", async () => {
  const { screen } = inspectTasks([taskView(await progressWhileRunning(...finishedInReverse(100, 0)))]);

  expect(screen().match(/step-\d+/g)).toEqual(["step-97", "step-98", "step-99", "step-100"]);
  for (const text of ["4 of 100", "50 unavailable", "46 earlier"]) expect(screen()).toContain(text);
});

describe("moving through the tasks", () => {
  const notesIn = (screen: string) => matches(screen, /note-\d+/g);
  const withOutput = (id: string) => viewOf([...calls(6), streamed(rows("note", 100).join("\n"))], id);

  it("pages the streaming output while the actions stay in place, unlike the arrows, which only select", () => {
    const { screen, press } = inspectTasks([withOutput("1")], { height: 30 });
    const latest = screen();
    expect(notesIn(latest)).toContain("note-100");

    const earlier = press(KEYS.pageUp);

    expect(notesIn(earlier)).not.toContain("note-100");
    expect(notesIn(earlier).length).toBeGreaterThan(0);
    for (const shown of [latest, earlier]) expect(stepsIn(shown)).toHaveLength(4);
    expect(press(KEYS.pageDown)).toBe(latest);
    for (const key of [KEYS.up, KEYS.down]) expect(notesIn(press(key))).toEqual(notesIn(latest));
  });

  it("returns to the position, selection and open details that each task was left with", () => {
    const { press } = inspectTasks([withOutput("1"), withOutput("2")], { height: 30 });
    const opened = press(...toLastAction, KEYS.up, ENTER);
    expect(resultsIn(opened)).toHaveLength(1);
    const first = press(KEYS.pageUp);
    expect(first).not.toBe(opened);

    const second = press(KEYS.left);
    expect(second).toContain("#2");
    expect(resultsIn(second)).toEqual([]);

    expect(press(KEYS.right)).toBe(first);
    expect(resultsIn(press(ENTER))).toEqual([]);
  });

  it("reaches every line of a long result with the page keys", () => {
    const lines = rows("line", 200);
    const view = viewOf([toolStart("call-1", "read", { path: "a.ts" }), toolEnd("call-1", "read", lines.join("\n"))]);
    const { press } = inspectTasks([view], { height: 24 });
    press(ENTER);

    const pages = [KEYS.pageUp, KEYS.pageDown].flatMap((key) => lines.map(() => press(key))).join("\n");

    expect(lines.filter((line) => !pages.includes(line))).toEqual([]);
  });

  it.each([
    ["the instructions", "p", "Original wording"],
    ["the details of an action", ENTER, "result-1"],
  ])("leaves %s with the first Escape and the inspector with the next", (_what, key, text) => {
    const { onClose, screen, press } = inspectCalls(1);
    const before = screen();
    expect(press(key)).toContain(text);

    expect(press(KEYS.escape)).toBe(before);
    expect(onClose).not.toHaveBeenCalled();

    press(KEYS.escape);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("goes back from the instructions, the details and the full history one Escape at a time", () => {
    const { onClose, press } = inspectCalls(6);
    const levels = [press(...toLastAction), press("h"), press(ENTER)];
    expect(new Set([...levels, press("p")]).size).toBe(4);

    expect(levels.map(() => press(KEYS.escape))).toEqual(levels.toReversed());
    expect(onClose).not.toHaveBeenCalled();

    press(KEYS.escape);
    expect(onClose).toHaveBeenCalledOnce();
  });
});

describe("the list of tasks", () => {
  const toTop = times(10, KEYS.up);
  const statuses: TaskStatus[] = ["running", "completed", "failed", "queued", "cancelled", "completed"];
  const mixed = statuses.map((status, index) => taskView({ id: `${index + 1}`, status }));
  const forty = Array.from({ length: 40 }, (_, index) => taskView({ id: `${index + 1}` }));

  function openList(views = mixed) {
    const opened = inspectTasks(views, { height: 24 });
    opened.press("l");
    return opened;
  }

  it("names the status of each task, and Enter inspects the one selected with the arrows", () => {
    const { screen, press } = openList();
    const list = screen();
    const listed = numbersIn(list);
    expect(listed).toHaveLength(mixed.length);
    for (const { id, status } of mixed) {
      expect(list.split("\n").find((row) => row.includes(`#${id}`))).toMatch(new RegExp(status, "i"));
    }

    const inspected = press(...toTop, KEYS.down, KEYS.down, ENTER);

    const { id, status } = mixed.find((view) => listed[2] === `#${view.id}`)!;
    expect(inspected).toMatch(new RegExp(status, "i"));
    expect(inspected).toContain(`Task 3 of 6 · #${id}`);
  });

  it.each(["f", "F"])("shows running, queued, completed, failed, cancelled and all tasks in turn after %s", (key) => {
    const { press } = openList();

    const listed = times(6, key).map((filter) => numbersIn(press(filter)).toSorted().join(" "));

    expect(listed).toEqual(["#1", "#4", "#2 #6", "#3", "#5", "#1 #2 #3 #4 #5 #6"]);
  });

  it("hints at its keys", () => {
    const list = openList().screen();

    for (const hint of [/↑↓ Select/, /\bEnter\b/, /\bTab\b/, /\bF\b/, /PgUp\/PgDn/, /\bEsc\/Ctrl\+C Back\b/]) {
      expect(list).toMatch(hint);
    }
  });

  it("scrolls to every task with the page keys", () => {
    const { press } = openList(forty);

    const pages = [KEYS.pageUp, KEYS.pageDown].flatMap((key) => forty.map(() => press(key)));

    expect(numbersIn(pages[0]!).length).toBeLessThan(40);
    expect(numbersIn(pages.join("\n"))).toHaveLength(40);
  });

  it("keeps the same task selected while others finish and new ones start", () => {
    const { inspector, screen, press } = openList();
    const [first, second] = numbersIn(screen()) as [string, string];
    press(...toTop, KEYS.down);

    inspector.update(taskView({ id: first.slice(1), status: "failed" }));
    inspector.update(taskView({ id: "7" }));

    expect(numbersIn(press(ENTER))).toEqual([second]);
  });

  it("returns from the inspector with its selection and scroll position, and closes with the next Escape", () => {
    const { onClose, press } = openList(forty);
    const list = press(...times(30, KEYS.down));
    expect(numbersIn(list).length).toBeLessThan(40);
    const inspected = press(ENTER);
    expect(numbersIn(inspected)).toHaveLength(1);

    expect(press(KEYS.escape)).toBe(list);
    expect(press(ENTER)).toBe(inspected);
    press(KEYS.escape);
    expect(onClose).not.toHaveBeenCalled();

    press(KEYS.escape);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("switches between the tasks of the current run and those of the session", { timeout: 20_000 }, async () => {
    const finished = ["Review auth", "Review billing"];
    const pi = await openPiRunning(finished.map(scout));
    for (const task of finished) await pi.finish(task);
    await pi.parentReplied();
    await pi.delegate([scout("Review cache")], 3);

    const opened = numbersIn(await openCommand(pi)).toSorted();
    const switched = numbersIn(await pressIn(pi, "\t")).toSorted();

    expect([opened, switched]).toEqual(expect.arrayContaining([["#3"], ["#1", "#2", "#3"]]));
    expect(numbersIn(await pressIn(pi, "\t")).toSorted()).toEqual(opened);
  });
});

async function pressIn(pi: Pi, key: string) {
  pi.press(key);
  await pi.settle();
  return pi.screen();
}

async function openCommand(pi: Pi) {
  pi.command("/taskcrew");
  await pi.settle();
  return pi.screen();
}

describe("/taskcrew", { timeout: 20_000 }, () => {
  const INSPECTED = /\bTask \d of \d\b/;

  it("opens the list of several tasks, to which Escape returns from a task before it returns to the parent", async () => {
    const pi = await openPiRunning([scout("Review auth"), scout("Review billing")]);

    const list = await openCommand(pi);
    expect(list).not.toMatch(INSPECTED);
    expect(numbersIn(list).toSorted()).toEqual(["#1", "#2"]);
    expect(await pressIn(pi, ENTER)).toMatch(INSPECTED);
    const returned = await pressIn(pi, KEYS.escape);
    expect(returned).not.toMatch(INSPECTED);
    expect(numbersIn(returned)).toEqual(numbersIn(list));

    await pressIn(pi, KEYS.escape);
    expect((await pi.panes()).live).toContain("2 running");
  });

  it("opens the only task itself, from which L opens the list", async () => {
    const pi = await openPiRunning([scout("Review auth")]);

    expect(await openCommand(pi)).toMatch(INSPECTED);
    await pressIn(pi, KEYS.escape);
    expect((await pi.panes()).live).toContain("1 running");

    await openCommand(pi);
    const list = await pressIn(pi, "l");
    expect(list).not.toMatch(INSPECTED);
    expect(numbersIn(list)).toEqual(["#1"]);
    await pressIn(pi, KEYS.escape);
    expect((await pi.panes()).live).toContain("1 running");
  });
});

it("reading a running call and the list through /taskcrew changes neither the tasks nor their replies", async () => {
  const { home, children, pi, cancel, call: delegation } = await runningReviews();
  const inspector = await pi.openInspector(home);
  await inspector.view();
  inspector.press(...TO_FIRST_TASK);
  await vi.waitFor(() => expect(inspector.screen()).toContain("grep"), patient);
  expect(inspector.screen()).not.toContain("TODO");

  inspector.press(ENTER);
  expect(inspector.screen()).toContain("TODO");
  inspector.press("h", KEYS.up, KEYS.down, KEYS.pageUp, KEYS.pageDown);
  inspector.press("l", KEYS.up, ENTER, KEYS.left, "p");
  expect(inspector.screen()).toContain("Review billing");
  expect(inspector.screen()).not.toMatch(/PRIVATE-THOUGHT|Do the work/);
  for (let presses = 0; presses < 8 && !inspector.closed(); presses++) inspector.press(KEYS.escape);
  await inspector.handled;

  expect(cancel.signal.aborted).toBe(false);
  await children.release();
  expect(JSON.parse(textOf(await delegation))).toEqual(finalReviewReplies);
  expect(children.launches().sort()).toEqual(["Review auth", "Review billing"]);
}, 20_000);
