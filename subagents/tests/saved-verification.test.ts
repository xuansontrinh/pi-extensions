import { DEFAULT_MAX_BYTES, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { describeCall, type CallDetails } from "../src/renderer.js";
import type { RunResult } from "../src/runner.js";
import { describeOutcomes, OUTCOMES_ENTRY, type CallOutcomes } from "../src/transcript.js";
import type { Usage } from "../src/types.js";
import { completed, failed } from "./support/delegation.js";
import { onlyGroup, openSavedPi, rewriteResults, scout, sequence, tasks, type Pi } from "./support/display.js";

vi.mock("../src/runner.js");

type Calls = Parameters<Pi["delegate"]>[0];
type Task = CallDetails["tasks"][number];

const REPLY = "Tokens expire late";
const OTHER_REPLY = "Totals are right";
const REPLACEMENT = "Details withheld";
const [START, END] = ["BEGIN REPORT", "END REPORT"];
const ERROR = "Model overloaded";
const PARTIAL_REPLY = "Half an answer";
const OTHER_ERROR = "Connection lost";
const REPLACED_REPLY = "Half of another answer";
const STALE = "Text of an earlier run";
const NOTICE = "unavailable";
const TOO_LONG = "over the limit";
const UNKNOWN = "Reply of a task (completeness unknown)";
const PARTIAL = "partial";
const PARTS = [
  ...[REPLY, OTHER_REPLY, REPLACEMENT, START, END, ERROR, PARTIAL_REPLY, OTHER_ERROR, REPLACED_REPLY, STALE],
  ...[NOTICE, TOO_LONG, UNKNOWN.replace(/[()]/g, "\\$&"), PARTIAL, "✓", "✗", "⊘", "\\$\\d+\\.\\d\\d"],
];

const report = completed([START, "x".repeat(DEFAULT_MAX_BYTES), END].join("\n"));
const partial = { ...failed(ERROR), partialOutput: PARTIAL_REPLY };
const batch = { tasks: tasks.slice(0, 3).map(scout) };
const batchResults = [report, completed(OTHER_REPLY), partial];

/** The label of a partial reply can come before or after the error of its task. */
const shownBatch = (reportLabel: string[], partialLabel: string) =>
  [
    [partialLabel, ERROR],
    [ERROR, partialLabel],
  ].map((failure) => [
    ...[NOTICE, TOO_LONG, ...reportLabel, START, END, ...reportLabel, OTHER_REPLY],
    ...[...failure, PARTIAL_REPLY],
  ]);

const withCost = <T extends { usage: Usage }>(ended: T, cost: number) => ({
  ...ended,
  usage: { ...ended.usage, cost },
});

const changeDetails =
  (change: (details: any) => object): ExtensionFactory =>
  (pi) =>
    void pi.on("tool_result", ({ details }) => ({ details: change(details) }));

const changeRequestAndTasks = (change: (task: Task) => object): ExtensionFactory[] => [
  (pi) =>
    void pi.on("tool_call", ({ input }) => {
      const [request = input] = (input as { tasks?: object[] }).tasks ?? [];
      Object.assign(request, { task: "Review the diff" });
    }),
  changeDetails((details) => ({ ...details, tasks: details.tasks.map(change) })),
];

async function expectInEveryView(
  calls: Calls,
  results: RunResult[],
  extensions: ExtensionFactory[],
  changeRecordedTask: (task: Task, call: number) => Task,
  allowed: string[][],
) {
  const { pi, sessionManager, resume } = await openSavedPi({ extensions });
  const save = sessionManager.appendCustomEntry.bind(sessionManager);
  let records = 0;
  vi.spyOn(sessionManager, "appendCustomEntry").mockImplementation((type, data) => {
    if (type !== OUTCOMES_ENTRY) return save(type, data);
    records++;
    const { place, outcomes } = data as CallOutcomes;
    const changed = outcomes.tasks.map((task) => changeRecordedTask(task, place.position));
    const { digest } = describeCall(outcomes.mode, changed, { content: [], isError: false });
    const matching = { ...outcomes.digest, tasks: digest.tasks };
    return save(type, describeOutcomes(place, { ...outcomes, tasks: changed, digest: matching }));
  });
  await pi.delegate(calls, results.length);
  results.forEach((result, index) => pi.runs[index]!.finish(result));
  await pi.parentReplied();
  expect(records).toBe(calls.length);

  for (const open of [async () => pi, resume]) {
    const shown = await open();
    for (const change of [shown.toggleExpansion, shown.replaceRows]) {
      await change();
      const group = (await onlyGroup(shown)).replace(/partial/gi, PARTIAL);
      expect(allowed).toContainEqual(sequence(group, PARTS));
    }
  }
}

describe("a result with intact task evidence", { timeout: 30_000 }, () => {
  describe.each<[string, object]>([
    ["no reply checksum", { replies: undefined }],
    ["a malformed reply checksum", { replies: "damaged" }],
    ["no content checksum", { content: undefined }],
    ["a malformed content checksum", { content: "damaged" }],
  ])("but %s", (_damage, damaged) => {
    it.each<[string, (task: Task) => Task, string]>([
      ["cost", (task) => withCost(task, 99), REPLY],
      ["cancellation after its reply was replaced", (task) => ({ ...task, status: "cancelled" }), REPLACEMENT],
    ])("shows no conflicting %s, and leaves the outcome of the next call", async (_conflict, change, shown) => {
      const next = ["✓", "$1.25", OTHER_REPLY];
      await expectInEveryView(
        tasks.slice(0, 2).map(scout),
        [withCost(completed(REPLY), 0.25), withCost(completed(OTHER_REPLY), 1.25)],
        [
          changeDetails((details) => ({ ...details, digest: { ...details.digest, ...damaged } })),
          rewriteResults("message_end", (text) => text.replace(REPLY, shown)),
        ],
        (task, call) => (call === 0 ? change(task) : task),
        [
          [NOTICE, shown, ...next],
          ["✓", "$0.25", shown, ...next],
        ],
      );
    });
  });
});

describe("a failed task whose request and usage were changed", { timeout: 30_000 }, () => {
  it.each([
    ["a stale error", STALE],
    ["a null error", null],
  ])("keeps its partial reply unless that was replaced, although %s was added to its details", async (_what, error) => {
    await expectInEveryView(
      tasks.slice(0, 2).map(scout),
      [partial, { ...failed(OTHER_ERROR), partialOutput: REPLACED_REPLY }],
      changeRequestAndTasks((task) => {
        expect(task).not.toHaveProperty("error");
        return { ...withCost(task, 99), error, output: task.output.replace(REPLACED_REPLY, STALE) };
      }),
      (task) => task,
      [[NOTICE, ERROR, PARTIAL, PARTIAL_REPLY, NOTICE, OTHER_ERROR]],
    );
  });
});

describe("a call that was too long to return", { timeout: 30_000 }, () => {
  it.each<[Task["status"], Task["status"], string[][]]>([
    ["completed", "failed", shownBatch([UNKNOWN], PARTIAL)],
    ["completed", "cancelled", shownBatch([UNKNOWN], PARTIAL)],
    ["failed", "cancelled", [[UNKNOWN], []].flatMap((label) => shownBatch(label, PARTIAL))],
    [
      "failed",
      "completed",
      [[UNKNOWN], []].flatMap((label) => [PARTIAL, UNKNOWN].flatMap((other) => shownBatch(label, other))),
    ],
  ])(
    "keeps every reply and error of a batch, labeled only by what is known, when %s tasks were saved as %s",
    async (status, conflicting, allowed) => {
      await expectInEveryView(
        [batch],
        batchResults,
        [],
        (task) => (task.status === status ? { ...task, status: conflicting } : task),
        allowed,
      );
    },
  );

  it.each([true, false])(
    "labels the replies of a batch, but not a complete single reply, whether saved with isPartial: %s",
    async (isPartial) => {
      await expectInEveryView(
        [batch, scout("Review docs")],
        [...batchResults, report],
        changeRequestAndTasks((task) => ({ ...withCost(task, 99), isPartial })),
        (task) => ({ ...task, isPartial }),
        shownBatch([UNKNOWN], PARTIAL).map((shown) => [...shown, NOTICE, TOO_LONG, START, END]),
      );
    },
  );
});
