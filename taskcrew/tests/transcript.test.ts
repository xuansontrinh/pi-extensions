import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { describeCall, type TaskResult } from "../src/renderer.js";
import {
  COMPLETION_MESSAGE,
  describeOutcomes,
  describeStart,
  GROUP_ENTRY,
  HISTORY_ENTRY,
  isSavedRun,
  lastTaskNumber,
  NUMBERS_ENTRY,
  OUTCOMES_ENTRY,
  recordedNumbers,
  savedTasks,
  shownTurns,
  ungroupedTurns,
} from "../src/transcript.js";
import { completionControls } from "./support/background-conversation.js";
import { NOW, taskView } from "./support/inspection.js";
import { unreadable } from "./support/outcomes.js";
import { makeTempDir } from "./support/temp-dir.js";

const requests = ["Review auth", "Review billing"].map((task) => ({ agent: "scout", task }));

function savedTurn(session = SessionManager.inMemory("/project")) {
  const calls = requests.map((request, index) => fauxToolCall("subagent", request, { id: `call-${index}` }));
  const replyId = session.appendMessage(fauxAssistantMessage(calls, { stopReason: "toolUse" }));
  const results = calls.map(({ id, name }) =>
    session.appendMessage({
      role: "toolResult",
      toolCallId: id,
      toolName: name,
      content: [{ type: "text", text: "Done" }],
      isError: false,
      timestamp: NOW,
    }),
  );
  return { session, calls, replyId, results };
}

it("a group still shows its turn when one of the results that it lists cannot be read", () => {
  const { session, replyId, results } = savedTurn();
  const listed = Object.defineProperty([...results], 0, unreadable);
  const group = session.getEntry(session.appendCustomEntry(GROUP_ENTRY, listed))!;

  expect(shownTurns(session, group).map((turn) => turn.replyId)).toEqual([replyId]);
  expect(ungroupedTurns(session)).toEqual([]);
});

it("a saved call is recognized by its arguments next to one whose arguments cannot be read", () => {
  const { session, calls } = savedTurn();
  const [damaged, intact] = calls.map((call) => call.arguments);
  Object.defineProperty(calls[0], "arguments", unreadable);

  expect(isSavedRun(session, intact)).toBe(true);
  expect(isSavedRun(session, damaged)).toBe(false);
});

const history = { file: "/history/child.jsonl", startedAt: NOW };
const start = (id: string) => describeStart(taskView({ id, history }));

function sessionWith(...entries: [type: string, data: unknown][]) {
  const session = SessionManager.inMemory("/project");
  entries.forEach(([type, data]) => session.appendCustomEntry(type, data));
  return session;
}

describe("the numbers that calls gave their tasks", () => {
  it.each([0, 1.5, -1, 2 ** 53, "9"])("do not count if one of them is %s", (invalid) => {
    const session = sessionWith(
      [NUMBERS_ENTRY, { numbers: [3, 4] }],
      [NUMBERS_ENTRY, { numbers: [8, invalid] }],
      [HISTORY_ENTRY, { ...start("5"), number: invalid }],
    );

    expect(lastTaskNumber(session)).toBe(4);
    expect(savedTasks(session)).toEqual([]);
  });

  it("tell those of a call without an outcome by its place, unless they do not fit its tasks", () => {
    const { session, calls, replyId } = savedTurn();
    const save = (position: number, numbers: number[]) =>
      session.appendCustomEntry(NUMBERS_ENTRY, { place: { replyId, position }, numbers });
    save(1, [2]);
    save(0, [3, 4]);
    save(2, [5]);

    expect(recordedNumbers(session)).toEqual([{ args: calls[1]!.arguments, numbers: [2] }]);
  });
});

describe("the tasks with a saved history", () => {
  /** Without a place, as for a call by another tool. */
  function outcomeOf(number: number, overrides: Partial<TaskResult>): [string, unknown] {
    const { id: _id, tools: _tools, ...view } = taskView({ status: "completed" });
    const task: TaskResult = { ...view, number, ...overrides };
    const content = [{ type: "text" as const, text: "Done" }];
    return [OUTCOMES_ENTRY, describeOutcomes(undefined, describeCall("single", [task], { content, isError: false }))];
  }

  it("have an unknown outcome without an error if their end was not recorded, and keep their number", () => {
    const session = sessionWith([HISTORY_ENTRY, start("7")]);

    const [task] = savedTasks(session);

    expect(task).toMatchObject({ id: "7", status: "unknown", history });
    expect(task!.output).toContain("not recorded");
    expect(task).not.toHaveProperty("error");
    expect(lastTaskNumber(session)).toBe(7);
  });

  it("have failed only if that was recorded", () => {
    const starts = ["1", "2"].map((id): [string, unknown] => [HISTORY_ENTRY, start(id)]);
    const session = sessionWith(...starts, outcomeOf(1, { status: "failed" }));

    expect(savedTasks(session)).toMatchObject([
      { id: "1", status: "failed" },
      { id: "2", status: "unknown" },
    ]);
  });

  it("have the recorded outcome of a call by another tool, but do not make up its reply", () => {
    const session = sessionWith(
      [HISTORY_ENTRY, start("1")],
      [HISTORY_ENTRY, start("2")],
      outcomeOf(1, { startedAt: NOW, endedAt: NOW + 5000 }),
      outcomeOf(2, { status: "cancelled" }),
    );

    expect(savedTasks(session)).toMatchObject([
      { id: "1", status: "completed", endedAt: NOW + 5000, output: expect.stringContaining("does not tell reliably") },
      { id: "2", status: "cancelled", output: "" },
    ]);
  });

  it.each([false, true])(
    "verifies a legacy completion only when its saved reply still matches (replaced: %s)",
    async (replace) => {
      const dir = await makeTempDir();
      const { session, replyId } = savedTurn(SessionManager.create(dir, join(dir, "sessions")));
      const place = { replyId, position: 0 };
      session.appendCustomEntry(NUMBERS_ENTRY, { place, numbers: [1] });
      session.appendCustomEntry(HISTORY_ENTRY, start("1"));
      const { id: _id, tools: _tools, ...task } = taskView({ status: "completed" });
      const reply = `Verified final reply ${completionControls[0]} ends here`;
      const content = [{ type: "text" as const, text: reply }];
      const isError = false;
      const record = describeOutcomes(place, describeCall("single", [{ ...task, number: 1 }], { content, isError }));
      const saved = replace ? [{ type: "text" as const, text: "Replaced reply" }] : content;
      session.appendCustomMessageEntry(COMPLETION_MESSAGE, saved, true, [{ block: 0, isError, record }]);
      const file = session.getSessionFile()!;
      const before = await readFile(file, "utf8");

      const restored = savedTasks(SessionManager.open(file));
      expect(restored).toMatchObject([{ status: "completed" }]);
      if (replace) {
        expect(restored[0]!.output).toContain("does not tell reliably");
        expect(restored[0]!.output).not.toContain("Replaced reply");
      } else {
        expect(restored[0]!.output).toMatch(/Verified final reply.*ends here/);
      }
      expect(await readFile(file, "utf8")).toBe(before);
    },
  );

  it.each([
    ["no data", undefined],
    ["no number", { ...start("1"), number: undefined }],
    ["no file", { ...start("1"), history: { startedAt: NOW } }],
    ["no time", { ...start("1"), history: { file: history.file } }],
    ["no instructions", { ...start("1"), task: undefined }],
  ])("leave out an entry with %s", (_, damaged) => {
    const session = sessionWith([HISTORY_ENTRY, damaged], [HISTORY_ENTRY, start("2")]);

    expect(savedTasks(session)).toMatchObject([{ id: "2" }]);
  });
});
