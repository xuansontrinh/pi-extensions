import { DEFAULT_MAX_BYTES, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { RunResult } from "../src/runner.js";
import { createTaskBoard } from "../src/tool.js";
import { OUTCOMES_ENTRY } from "../src/transcript.js";
import { completed, failed } from "./support/delegation.js";
import {
  changeDetails,
  expectOneGroup,
  gate,
  openPi,
  openPiRunning,
  overlappingCalls,
  rewriteResults,
  scout,
  shownIn,
  tasks,
  type Pi,
} from "./support/display.js";
import { KEYS, scoutHome, taskView } from "./support/inspection.js";
import { interceptExit, unreadable, withUnreadable } from "./support/outcomes.js";

vi.mock("../src/runner.js");

const REPLACEMENT = "FINAL REDACTED";
const WITHHELD = "does not tell reliably what this task";
const ORIGINALS = /Tokens expire late|Model overloaded|Half an answer|Keys may collide/;
const priced = (result: RunResult): RunResult => ({ ...result, usage: { ...result.usage, cost: 0.0421 } });
const outcomes = [
  priced(completed("Tokens expire late")),
  priced({ ...failed("Model overloaded"), partialOutput: "Half an answer" }),
  priced(completed("Keys may collide")),
];
const statuses = ["completed", "failed", "completed"];
const batch = [{ tasks: overlappingCalls }];

const replaceWith =
  (changes: object): ExtensionFactory =>
  (pi) => {
    pi.on("message_end", ({ message }) =>
      message.role === "toolResult"
        ? { message: { ...message, ...changes, content: [{ type: "text" as const, text: REPLACEMENT }] } }
        : undefined,
    );
  };
const replaceAndRename = replaceWith({ toolName: "redacted" });

const changeRequest: ExtensionFactory = (pi) => {
  pi.on("tool_call", ({ input }) => void Object.assign(input, { task: "Review auth" }));
};

const spoilRecords =
  (property: string): ExtensionFactory =>
  (pi) => {
    pi.on("message_end", (_event, { sessionManager }) => {
      for (const entry of sessionManager.getEntries()) {
        if (entry.type !== "custom" || entry.customType !== OUTCOMES_ENTRY) continue;
        Object.defineProperty(entry.data, property, unreadable);
      }
    });
  };

const delayLaterResults =
  (ready: Promise<void>): ExtensionFactory =>
  (pi) => {
    let results = 0;
    pi.on("message_end", async ({ message }) => {
      if (message.role === "toolResult" && results++ > 0) await ready;
    });
  };

async function finishAll(pi: Pi, results = outcomes) {
  for (const [index, result] of results.entries()) await pi.finish(tasks[index]!, result);
  await pi.parentReplied();
}

async function inspect(pi: Pi) {
  pi.command("/subagents");
  await pi.settle();
}

/** The inspector covers the whole screen, so nothing of the conversation is included. */
async function inspectedTasks(pi: Pi, count: number) {
  const screens: string[] = [];
  for (let index = 1; index <= count; index++) {
    expect(pi.screen()).toMatch(new RegExp(`^Task ${index}/${count} · scout · \\w+ #${index}\\b`));
    screens.push(pi.screen());
    pi.press(KEYS.right);
    await pi.settle();
  }
  return screens;
}

function expectOwnMetadataOnly(screens: string[]) {
  for (const [index, screen] of screens.entries()) {
    expect(screen).not.toMatch(ORIGINALS);
    for (const text of [tasks[index]!, statuses[index]!, "$0.0421", "acme/fast"]) expect(screen).toContain(text);
  }
}

describe("the inspector after Pi has finalized the results", { timeout: 20_000 }, () => {
  it.each<[string, ExtensionFactory]>([
    ["tool_result", rewriteResults("tool_result", () => REPLACEMENT)],
    ["message_end", rewriteResults("message_end", () => REPLACEMENT)],
    ["message_end, which renames them too", replaceAndRename],
  ])("shows what replaced the replies of single calls in %s, next to their own metadata", async (_hook, extension) => {
    const pi = await openPiRunning(overlappingCalls, { extensions: [extension] });
    await finishAll(pi);

    await inspect(pi);

    const screens = await inspectedTasks(pi, 3);
    expectOwnMetadataOnly(screens);
    for (const screen of screens) expect(screen).toContain(REPLACEMENT);
  });

  it("withholds the replies of a batch whose result was replaced, and keeps the metadata of each task", async () => {
    const pi = await openPiRunning(batch, { started: 3, extensions: [replaceAndRename] });
    await finishAll(pi);

    await inspect(pi);

    const screens = await inspectedTasks(pi, 3);
    expectOwnMetadataOnly(screens);
    for (const screen of screens) {
      expect(screen).toContain(WITHHELD);
      expect(screen).not.toContain(REPLACEMENT);
    }
  });

  it("withholds a reply when nothing verifies the outcome of its call", async () => {
    const extensions = [changeRequest, replaceWith({ details: {} })];
    const pi = await openPiRunning([scout("Review docs")], { extensions });
    await finishAll(pi, outcomes.slice(0, 1));

    await inspect(pi);

    const [screen] = await inspectedTasks(pi, 1);
    expect(screen).toContain(WITHHELD);
    expect(screen).not.toMatch(ORIGINALS);
  });

  it("keeps the replies that Pi returned when another extension leaves details whose replies cannot be read", async () => {
    const exit = interceptExit();
    const withoutReplies = (details: any) => ({
      ...details,
      tasks: details.tasks.map((task: object) => Object.defineProperty({ ...task }, "output", unreadable)),
    });
    const extensions = [changeDetails("message_end", withoutReplies)];
    const pi = await openPiRunning(overlappingCalls.slice(0, 2), { extensions });
    await finishAll(pi, outcomes.slice(0, 2));

    const results = ["Tokens expire late", "Model overloaded"];
    const group = await expectOneGroup(pi, results, [...results, "Half an answer"]);
    expect(group).toMatch(/^Subagents: 1 completed · 1 failed/);
    await inspect(pi);
    const [auth, billing] = await inspectedTasks(pi, 2);
    expect(auth).toContain("Tokens expire late");
    expect(billing).toContain("Error: Model overloaded");
    expect(billing).not.toContain("Half an answer");
    expect(exit).not.toHaveBeenCalled();
  });

  it.each(["tasks.0.status", "place", "digest"])(
    "keeps the replies and outcomes when another extension leaves details with an unreadable %s",
    async (path) => {
      const exit = interceptExit();
      const extensions = [changeDetails("message_end", (details) => withUnreadable(details, path))];
      const pi = await openPiRunning(overlappingCalls.slice(0, 2), { extensions });
      await finishAll(pi, outcomes.slice(0, 2));

      const group = await expectOneGroup(pi, ["Tokens expire late", "Model overloaded", "Half an answer"]);
      expect(group).toMatch(/^Subagents: 1 completed · 1 failed/);
      await inspect(pi);
      const [auth, billing] = await inspectedTasks(pi, 2);
      expect(auth).toContain("Tokens expire late");
      expect(billing).toMatch(/Error: Model overloaded\s+Half an answer/);
      expect(exit).not.toHaveBeenCalled();
    },
  );

  it.each(["place", "outcomes", "digest"])(
    "withholds the replies that the conversation still shows when the saved outcomes have an unreadable %s",
    async (property) => {
      const exit = interceptExit();
      const pi = await openPiRunning(overlappingCalls.slice(0, 2), { extensions: [spoilRecords(property)] });
      await finishAll(pi, outcomes.slice(0, 2));

      const group = await expectOneGroup(pi, ["Tokens expire late", "Model overloaded"]);
      expect(group).toMatch(/^Subagents: 2 calls without statuses/);
      await inspect(pi);
      const screens = await inspectedTasks(pi, 2);
      expectOwnMetadataOnly(screens);
      for (const screen of screens) expect(screen).toContain(WITHHELD);
      expect(exit).not.toHaveBeenCalled();
    },
  );

  it("replaces a reply that is on screen", async () => {
    const pi = await openPiRunning([scout("Review auth")], { extensions: [replaceAndRename] });
    await pi.report("Review auth", undefined, "Tokens expire late");
    await inspect(pi);
    expect(pi.screen()).toContain("Tokens expire late");

    await finishAll(pi, outcomes.slice(0, 1));

    expect(pi.screen()).toMatch(/^Task 1\/1 · scout · completed/);
    expect(pi.screen()).toContain(REPLACEMENT);
    expect(pi.screen()).not.toMatch(ORIGINALS);
  });

  it.each([
    ["single calls", overlappingCalls],
    ["a batch", batch],
  ])("keeps the replies, errors and partial replies of %s that nothing has changed", async (_name, calls) => {
    const pi = await openPiRunning(calls, { started: 3 });
    await finishAll(pi);

    await inspect(pi);

    const [auth, billing, cache] = await inspectedTasks(pi, 3);
    expect(auth).toContain("Tokens expire late");
    expect(billing).toMatch(/Error: Model overloaded\s+Half an answer/);
    expect(cache).toContain("Keys may collide");
  });

  it.each([
    ["a single call", [scout("Review auth")], 1],
    ["a batch", batch, 3],
  ])("keeps the end of a reply that was too long for the result of %s", async (_name, calls, count) => {
    const pi = await openPiRunning(calls, { started: count });
    const long = completed(`${"x".repeat(DEFAULT_MAX_BYTES)}\nEND REPORT`);
    await finishAll(pi, [long, ...outcomes.slice(1, count)]);

    await inspect(pi);

    expect((await inspectedTasks(pi, count))[0]).toContain("END REPORT");
  });
});

describe.each(["regular", "fullscreen"] as const)("the inspector during a turn in %s mode", (tuiMode) => {
  it.each([
    ["is opened after Pi saved a result, while the next call runs", "sequential", false],
    ["is open when Pi saves a result, while the next call runs", "sequential", true],
    ["is opened after Pi saved a result, while the next one is delayed", "parallel", false],
    ["is open when Pi saves a result, while the next one is delayed", "parallel", true],
  ] as const)("shows what replaced a reply if it %s", { timeout: 20_000 }, async (_name, execution, isOpen) => {
    const laterResults = gate();
    const extensions = [delayLaterResults(laterResults.opened), replaceAndRename];
    const pi = await openPi(await scoutHome(), { tuiMode, extensions });
    onTestFinished(laterResults.open);
    pi.runtime.session.agent.toolExecution = execution;
    const isSequential = execution === "sequential";
    await pi.delegate(overlappingCalls.slice(0, 2), isSequential ? 1 : 2);
    if (isOpen) await inspect(pi);

    await pi.finish("Review auth", outcomes[0]);
    if (!isSequential) await pi.finish("Review billing", outcomes[2]);
    if (!isOpen) await inspect(pi);

    expect(pi.screen()).toContain("scout · completed");
    expect(pi.screen()).toContain(REPLACEMENT);
    expect(pi.screen()).not.toMatch(ORIGINALS);
    if (isSequential) {
      pi.press(KEYS.right);
      await pi.report("Review billing", "grep", "Halfway there");
      expect(pi.screen()).toContain("Task 2/2 · scout · running");
      for (const text of ["grep", "Halfway there"]) expect(pi.screen()).toContain(text);
    }
    pi.press(KEYS.escape);
    await pi.settle();
    expect(await shownIn(pi, [REPLACEMENT])).toEqual([]);

    if (isSequential) await pi.finish("Review billing", outcomes[2]);
    laterResults.open();
    await pi.parentReplied();
    await expectOneGroup(pi, [REPLACEMENT, REPLACEMENT], [REPLACEMENT]);
  });
});

it("does not bring back a task that the history has dropped", () => {
  const board = createTaskBoard();
  board.set(taskView({ id: "kept", status: "completed", output: "Done" }));

  board.finalize([taskView({ id: "dropped" }), taskView({ id: "kept" })], undefined);

  expect(board.list()).toMatchObject([{ id: "kept", output: expect.stringContaining(WITHHELD) }]);
});
