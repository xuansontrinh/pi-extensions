import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readTaskHistory, type ChildHistory } from "../src/history-reader.js";
import { describeCall, outcomesOf, type TaskView } from "../src/renderer.js";
import {
  describeNumbers,
  describeOutcomes,
  describeStart,
  HISTORY_ENTRY,
  NUMBERS_ENTRY,
  OUTCOMES_ENTRY,
  savedResults,
  savedTasks,
} from "../src/transcript.js";
import type { ToolActivity } from "../src/types.js";
import { REPLY_WITHHELD } from "../src/verification.js";
import { ENTER, inspectTasks } from "./support/activity.js";
import { KEYS, NOW, taskView } from "./support/inspection.js";
import { resultFor } from "./support/saved-child.js";

vi.mock("../src/history-reader.js");

const history = { file: "/history/child.jsonl", startedAt: NOW };
const call = (number: number, state: ToolActivity["state"] = "done"): ToolActivity => ({
  name: "read",
  label: `Read step-${number}.ts`,
  number,
  state,
});
const calls = (count: number) => Array.from({ length: count }, (_, index) => call(index + 1));
const stepsIn = (screen: string) => (screen.match(/step-\d+/g) ?? []).map((step) => Number(step.slice(5)));

function savesHistory(saved: Partial<ChildHistory>) {
  vi.mocked(readTaskHistory).mockResolvedValue({
    state: "complete",
    calls: [],
    messages: [],
    ...saved,
  });
}

/** Draws once more when the history that the first drawing asked for has been read. */
async function inspectSaved(overrides: Partial<TaskView>, options?: Parameters<typeof inspectTasks>[1]) {
  const inspected = inspectTasks([taskView({ status: "completed", history, ...overrides })], options);
  const drawn = async (...keys: string[]) => {
    inspected.press(...keys);
    await Promise.resolve();
    return inspected.screen();
  };
  return { ...inspected, drawn };
}

beforeEach(() => {
  vi.mocked(readTaskHistory).mockReset();
});

it("a saved call without a result says so in its details", async () => {
  savesHistory({ calls: [call(1), call(2, "unfinished")] });
  const { drawn } = await inspectSaved({});

  expect(await drawn()).toContain("⊘ Read step-2.ts");
  expect(await drawn(ENTER)).toContain("No result was saved.");
});

it("what the agent said is shown in the full history only, between the calls, without its final reply", async () => {
  const messages = [
    { text: "First words.", after: 0 },
    { text: "Between the calls.", after: 1 },
  ];
  savesHistory({ calls: calls(2), messages, reply: { text: "The finding.", after: 2, isBrokenOff: false } });
  const { drawn } = await inspectSaved({ output: "The finding." });

  expect(await drawn()).not.toMatch(/First words|Between the calls/);
  const log = await drawn("h");

  expect(log.match(/First words|step-\d|Between the calls|The finding/g)).toEqual([
    "First words",
    "step-1",
    "Between the calls",
    "step-2",
    "The finding",
  ]);
});

it.each(["completed", "failed", "cancelled"] as const)(
  "the saved reply of a %s task is not shown if the parent received something else, unlike an equal message",
  async (status) => {
    const text = "The finding.";
    savesHistory({ calls: calls(1), messages: [{ text, after: 0 }], reply: { text, after: 1, isBrokenOff: false } });
    const { drawn } = await inspectSaved({ status, output: "Redacted." });
    await drawn();

    const log = await drawn("h");

    expect(log.match(/The finding|step-\d|Redacted/g)).toEqual(["The finding", "step-1", "Redacted"]);
  },
);

it("messages of a task that made no calls can be opened", async () => {
  savesHistory({ messages: [{ text: "Interrupted words.", after: 0 }] });
  const { drawn } = await inspectSaved({ output: "The finding." });

  await drawn();

  expect(await drawn("h")).toContain("Interrupted words.");
});

it("a running task reads its saved calls only for the full history, and again once it has made more", async () => {
  const running = (count: number) =>
    taskView({ status: "running", history, toolCount: count, tools: calls(count).slice(-2) });
  savesHistory({ state: "incomplete", calls: calls(6) });
  const { inspector, drawn } = await inspectSaved(running(6));

  expect(await drawn()).toMatch(/2 of 6.*Show 4 earlier/);
  expect(readTaskHistory).not.toHaveBeenCalled();

  const log = await drawn("h");
  expect(stepsIn(log)).toEqual([1, 2, 3, 4, 5, 6]);
  // The child has not saved everything yet.
  expect(log).not.toContain("History incomplete");
  await drawn();
  expect(readTaskHistory).toHaveBeenCalledTimes(1);

  savesHistory({ calls: calls(9) });
  inspector.update(running(8));
  expect(stepsIn(await drawn())).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  expect(readTaskHistory).toHaveBeenCalledTimes(2);
});

it.each([50, 49, 0])("saved calls fill the gap between %i running ones and the latest 50 of 100", async (count) => {
  const all = calls(100);
  savesHistory({ calls: all });
  const tools = [...all.slice(0, count).map((older) => ({ ...older, state: "running" as const })), ...all.slice(50)];
  const status = count > 0 ? "running" : "completed";
  const { drawn } = await inspectSaved({ status, toolCount: 100, tools }, { height: 200 });
  await drawn();

  const log = await drawn("h");

  expect(stepsIn(log)).toEqual(all.map(({ number }) => number));
  expect(log.match(/▶ Read/g) ?? []).toHaveLength(count);
  expect(log).toMatch(/ACTIVITY LOG +100 of 100/);
  expect(log).not.toContain("unavailable");
});

it("an older call that finishes after the history was read stays selected and open, with its saved result", async () => {
  const newest = calls(51).slice(1);
  const running = (tools: ToolActivity[]) => taskView({ status: "running", history, toolCount: 51, tools });
  savesHistory({ state: "incomplete", calls: [call(1, "unfinished"), ...newest] });
  const { inspector, screen, drawn } = await inspectSaved(running([call(1, "running"), ...newest]));
  await drawn("h");
  const toFirstCall = Array<string>(50).fill(KEYS.up);
  expect(await drawn(...toFirstCall, ENTER)).toMatch(/^› +1\. ▾ ▶ [^]*Still running/m);

  savesHistory({ calls: [{ ...call(1), result: "Result 1." }, ...newest] });
  inspector.update(running(newest));

  await vi.waitFor(() => expect(screen()).toMatch(/^› +1\. ▾ ✓ Read step-1\.ts[^]*Result 1\./m));
});

describe("calls that tools made while other tools ran", () => {
  const step = (number: number, place: string, source: string): ToolActivity => ({
    ...call(number),
    place,
    result: `${source} ${place}.`,
  });
  // Tools 1 and 2 ran at once and made their calls in turns, which the saved order does not tell.
  const places = ["1", "2", "1/1", "2/1", "1/2", "3"];
  const live = places.map((place, index) => step(index + 1, place, "Live"));
  const saved = ["1", "2", "1/1", "1/2", "2/1", "3"].map((place, index) => step(index + 1, place, "Saved"));
  const resultsIn = (screen: string) => screen.match(/(?:Live|Saved) \S+(?=\.)/g);
  const openAll = places.flatMap(() => [ENTER, KEYS.up]);

  it("have their own details once some of them have left the memory", async () => {
    savesHistory({ calls: saved });
    const { drawn } = await inspectSaved({ toolCount: 6, tools: live.slice(-3) });
    await drawn();

    expect(await drawn("h")).toMatch(/ACTIVITY LOG +6 of 6/);
    const results = ["Saved 1", "Saved 2", "Saved 1/1", "Live 2/1", "Live 1/2", "Live 3"];
    expect(resultsIn(await drawn(...openAll))).toEqual(results);
  });

  it("keep their numbers and stay open when they leave the memory", async () => {
    savesHistory({ calls: saved });
    const { inspector, press, drawn } = await inspectSaved({ toolCount: 6, tools: live });
    await drawn("h");
    expect(resultsIn(press(KEYS.up, KEYS.up, ENTER))).toEqual(["Live 2/1"]);

    inspector.update(taskView({ status: "completed", history, toolCount: 6, tools: live.slice(-1) }));

    expect(resultsIn(await drawn())).toEqual(["Saved 2/1"]);
  });

  it("leave a gap in the count, not in the later calls, if Pi did not save all of them", async () => {
    const messages = [{ text: "Before the last call.", after: 5 }];
    savesHistory({ state: "incomplete", calls: saved.filter(({ place }) => place !== "2/1"), messages });
    const { drawn } = await inspectSaved({ toolCount: 6, tools: live.slice(-1) });
    await drawn();

    const log = await drawn("h");
    expect(log).toMatch(/ACTIVITY LOG +5 of 6 .*1 unavailable/);
    expect(log).toContain("History incomplete");
    expect(resultsIn(await drawn(ENTER))).toEqual(["Live 3"]);
  });
});

it("a missing history keeps the calls in memory and counts the other ones as unavailable", async () => {
  savesHistory({ state: "missing" });
  const { drawn } = await inspectSaved({ toolCount: 5, tools: calls(5).slice(-2) });

  const screen = await drawn();

  expect(screen).toContain("History missing");
  expect(screen).toMatch(/2 of 5.*3 unavailable/);
  expect(stepsIn(screen)).toEqual([4, 5]);
});

describe("a task restored from history", () => {
  const unknown = taskView({ id: "2", status: "unknown", history, isRestored: true, output: "Not recorded." });

  it("shows saved activity but no error or end for an unknown outcome", async () => {
    savesHistory({ calls: [call(1), call(2, "unfinished")] });
    const { drawn } = await inspectSaved(unknown);

    await drawn();
    const screen = await drawn();

    expect(screen).toMatch(/\? Unknown\n[^]*OUTCOME ─+\nNot recorded\./);
    expect(stepsIn(screen)).toEqual([1, 2]);
    expect(screen).not.toMatch(/Error|Failed|Finished|Live|FINAL RESULT|AGENT MESSAGE|History incomplete/);
  });

  const receipt = (number: number) => JSON.stringify({ background: true, tasks: [{ number, status: "running" }] });

  function restore(text: string, details?: unknown) {
    const session = SessionManager.inMemory("/project");
    const request = fauxToolCall("subagent", { agent: unknown.agent, task: unknown.task });
    const replyId = session.appendMessage(fauxAssistantMessage(request, { stopReason: "toolUse" }));
    const place = { replyId, position: 0 };
    session.appendCustomEntry(NUMBERS_ENTRY, describeNumbers(place, [2], false));
    session.appendCustomEntry(HISTORY_ENTRY, describeStart(unknown));
    const content = [{ type: "text", text }];
    if (details === undefined) {
      const task = { ...unknown, number: 2, status: "completed" as const, output: text };
      const call = describeCall("single", [task], { content, isError: false });
      session.appendCustomEntry(OUTCOMES_ENTRY, describeOutcomes(place, outcomesOf(call)));
      details = { ...call, place };
    }
    session.appendMessage(resultFor(request.id, request.name, { content, details }));
    const [result] = savedResults({ replyId, calls: [request], entries: session.getBranch() });
    expect(result).not.toHaveProperty("background");
    return savedTasks(session)[0]!;
  }

  it("keeps a verified foreground label when the reply matches its own numbered receipt", async () => {
    const text = receipt(2);
    const restored = restore(text);
    expect(restored).toMatchObject({ status: "completed", mode: "foreground", output: text });
    savesHistory({});
    const { drawn } = await inspectSaved(restored);
    expect(await drawn()).toContain("Crew member · Foreground");
  });

  it("shows the last foreground message in full history even if the result resembles another task's receipt", async () => {
    savesHistory({ calls: [call(1)], reply: { text: "The finding.", after: 1, isBrokenOff: false } });
    const { drawn } = await inspectSaved(restore(receipt(3), { filtered: true }));
    await drawn();

    expect(await drawn("h")).toMatch(/step-1[^]*Agent message[^]*The finding\.[^]*OUTCOME/);
  });

  it.each([
    ["text", "Accepted", { background: true }],
    ["details", receipt(2), { filtered: true }],
  ] as const)("withholds a moved child's reply when a hook rewrites the receipt %s", async (_, text, details) => {
    savesHistory({ calls: [call(1)], reply: { text: "Private finding.", after: 1, isBrokenOff: false } });
    const restored = restore(text, details);
    expect(restored).toMatchObject({ status: "unknown", mode: "background", output: REPLY_WITHHELD });
    const { drawn } = await inspectSaved(restored);
    await drawn();
    const log = await drawn("h");
    expect(log).toContain("step-1");
    expect(log).toContain(REPLY_WITHHELD);
    expect(log).not.toContain("Private finding.");
  });

  it("counts and filters unknown outcomes separately from failures", () => {
    const { press } = inspectTasks([taskView({ id: "1", status: "failed" }), unknown]);
    const list = press("l");
    expect(list).toMatch(/\[All 2\] +Failed 1 +Unknown 1/);
    expect(list).toMatch(/#2 +\? Unknown .*Outcome not recorded/);

    const listed = Array.from({ length: 7 }, () => press("f").match(/#\d/g) ?? []);

    expect(listed).toEqual([[], [], [], ["#1"], [], ["#2"], ["#2", "#1"]]);
  });
});

describe("a task that the board has dropped", () => {
  const live = (id: string) => taskView({ id, status: "completed", history, toolCount: 6, tools: calls(6).slice(-4) });
  const saved = (id: string) => taskView({ id, status: "completed", history, isRestored: true });

  it("does not change while it is inspected, even if its history is gone", async () => {
    savesHistory({ state: "missing" });
    const { inspector, screen, press } = inspectTasks([live("1"), live("2")]);
    press(KEYS.up, ENTER);
    await Promise.resolve();
    const before = screen();

    inspector.restore(saved("1"));
    // The result of its call is saved only later.
    inspector.restore(saved("1"));

    expect(before).toMatch(/History missing[^]*▾ ✓ Read step-5\.ts/);
    expect(screen()).toBe(before);
  });

  it("keeps no calls in memory once another one is inspected, and reads them when it is again", async () => {
    savesHistory({ calls: calls(6) });
    const { inspector, screen, press } = inspectTasks([live("1"), live("2")]);
    inspector.restore(saved("1"));
    press(KEYS.left);
    inspector.restore(saved("2"));

    expect(stepsIn(press(KEYS.right))).toEqual([]);
    await Promise.resolve();

    expect(screen()).toContain("Task 2 of 2 · #1");
    expect(stepsIn(screen())).toEqual([3, 4, 5, 6]);
  });

  it("keeps its scroll position until its calls have been read", async () => {
    savesHistory({ calls: calls(6) });
    // Fits on the screen only as long as the calls are missing.
    const output = Array.from({ length: 21 }, (_, index) => `line-${index}`).join("\n");
    const running = { ...live("1"), status: "running" as const, output };
    const { inspector, screen, press } = inspectTasks([running, live("2")], { height: 34 });
    const before = press(KEYS.pageUp);
    expect(before).not.toContain("line-20");
    press(KEYS.left);
    inspector.update({ ...live("1"), output });
    inspector.restore({ ...saved("1"), output });

    press(KEYS.right);
    await Promise.resolve();

    expect(stepsIn(screen())).toEqual([3, 4, 5, 6]);
    expect(screen().match(/line-\d+/g)).toEqual(before.match(/line-\d+/g));
  });
});

describe("a task that is inspected again", () => {
  const leaving = [
    ["another task", KEYS.left, KEYS.right],
    ["the list", "l", ENTER],
  ] as const;

  /** Has the third of nine calls open in the full history of the first task. */
  async function inspectThirdCall() {
    savesHistory({ calls: calls(9).map((saved) => ({ ...saved, result: `Result ${saved.number}.` })) });
    const views = ["1", "2"].map((id) => taskView({ id, status: "completed", history, toolCount: 9 }));
    const { press, screen } = inspectTasks(views, { height: 14 });
    const drawn = async (...keys: string[]) => {
      press(...keys);
      await Promise.resolve();
      return screen();
    };
    await drawn();
    await drawn("h");
    return { press, drawn, before: await drawn(...Array<string>(6).fill(KEYS.up), ENTER) };
  }

  it.each(leaving)("after %s, has its selection, open calls and scroll position", async (_what, leave, back) => {
    const { drawn, before } = await inspectThirdCall();
    expect(before).toMatch(/› 3\. ▾ [^]*Result 3\./);

    await drawn(leave);

    expect(await drawn(back)).toBe(before);
  });

  it.each(leaving)("after %s, shows nothing of a history that was removed meanwhile", async (_what, leave, back) => {
    const { press, drawn } = await inspectThirdCall();
    await drawn(leave);
    savesHistory({ state: "missing" });

    expect(press(back)).not.toMatch(/step-|Result/);
    const screen = await drawn();

    expect(screen).toContain("History missing");
    expect(screen).not.toMatch(/step-|Result/);
  });

  it("does not show what was read for an earlier look at it", async () => {
    let finishFirst!: (saved: ChildHistory) => void;
    vi.mocked(readTaskHistory).mockReturnValueOnce(new Promise((resolve) => (finishFirst = resolve)));
    const views = ["1", "2"].map((id) => taskView({ id, status: "completed", history }));
    const { press, screen } = inspectTasks(views);
    screen();
    savesHistory({ state: "missing" });
    press("l", ENTER);

    finishFirst({ state: "complete", calls: calls(3), messages: [] });
    await vi.waitFor(() => expect(screen()).toContain("History missing"));

    expect(stepsIn(screen())).toEqual([]);
  });
});

it("one of two thousand saved calls is reached and opened before the test times out", async () => {
  savesHistory({ calls: calls(2000).map((saved) => ({ ...saved, result: `Result ${saved.number}.` })) });
  const { drawn } = await inspectSaved({});
  await drawn();

  await drawn("h", ...Array<string>(20).fill(KEYS.up));

  expect(await drawn(ENTER)).toContain("Result 1980.");
});
