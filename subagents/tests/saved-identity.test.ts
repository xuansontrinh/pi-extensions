import type { ExtensionFactory, TuiMode } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import type { RunResult } from "../src/runner.js";
import { completed, failed } from "./support/delegation.js";
import { expectOneGroup, LARGE, openSavedPi, scout, sequence, type Pi } from "./support/display.js";

vi.mock("../src/runner.js");

type Calls = Parameters<Pi["delegate"]>[0];
type Options = Parameters<typeof openSavedPi>[0];

const shareCallId: ExtensionFactory = (pi) => {
  pi.on("message_end", ({ message }) => {
    if (message.role !== "assistant") return undefined;
    const content = message.content.map((block) => (block.type === "toolCall" ? { ...block, id: "same-id" } : block));
    return { message: { ...message, content } };
  });
};

const copyAsTheyFinish = (): ExtensionFactory => {
  let copied: unknown;
  return (pi) => {
    pi.on("tool_result", ({ details }) => ({ details: (copied ??= details) }));
  };
};

const copyAsPiSavesThem = (): ExtensionFactory => {
  let copied: any;
  return (pi) => {
    pi.on("message_end", ({ message }) =>
      message.role === "toolResult" ? { message: { ...message, details: (copied ??= message.details) } } : undefined,
    );
  };
};

/** Finishes the runs by their position, because identical tasks have nothing else to tell them apart. */
async function finishedSession(calls: Calls, results: RunResult[], options: Options) {
  const session = await openSavedPi(options);
  const { pi } = session;
  await pi.delegate(calls, results.length);
  for (const [index, result] of [...results.entries()].toReversed()) {
    pi.runs[index]!.finish(result);
    await pi.settle();
  }
  await pi.parentReplied();
  return session;
}

describe("details that another extension copies between calls", { timeout: 30_000 }, () => {
  const auth = scout("Review auth");
  const REPLY = "No findings";
  const identical = { ...auth, model: "acme/slow", thinkingLevel: "low" };
  const batch = { tasks: [identical, identical] };
  const results = [completed, failed, completed, failed].map((outcome, index) => {
    const result = outcome(REPLY);
    return { ...result, usage: { ...result.usage, input: 1200 + index * 1000, cost: index + 0.25 } };
  });

  async function expectOwnOutcomes(pi: Pi) {
    const group = await expectOneGroup(pi, Array(4).fill(REPLY), [REPLY]);
    expect({
      statuses: sequence(group, ["✓", "✗"]),
      input: sequence(group, ["\\d\\.2k"]),
      cost: sequence(group, ["\\$\\d\\.\\d\\d"]),
    }).toEqual({
      statuses: ["✓", "✗", "✓", "✗"],
      input: ["1.2k", "2.2k", "3.2k", "4.2k"],
      cost: ["$0.25", "$1.25", "$2.25", "$3.25"],
    });
  }

  describe.each<[string, () => ExtensionFactory, TuiMode]>([
    ["as they finish", copyAsTheyFinish, "regular"],
    ["as Pi saves them", copyAsPiSavesThem, "fullscreen"],
  ])("%s", (_moment, copyDetails, tuiMode) => {
    it.each<[string, Calls]>([
      ["calls", [identical, identical, identical, identical]],
      ["batches", [batch, batch]],
    ])("leave identical %s their own outcomes and usage, with each reply saved and sent once", async (_name, calls) => {
      const options = { extensions: [shareCallId, copyDetails()], tuiMode, size: { ...LARGE, rows: 100 } };
      const { pi, sessionManager, resume } = await finishedSession(calls, results, options);
      expect(JSON.stringify(pi.contexts[0])).not.toMatch(/call-\d/);

      await pi.toggleExpansion();
      await expectOwnOutcomes(pi);
      await pi.replaceRows();
      await expectOwnOutcomes(pi);
      const displayData = sessionManager.getEntries().filter(({ type }) => type === "custom");
      expect(JSON.stringify(displayData)).not.toContain(REPLY);

      const resumed = await resume();
      await resumed.toggleExpansion();
      await expectOwnOutcomes(resumed);
      await resumed.ask("Carry on.");
      expect(resumed.contexts[0]!.slice(0, -2)).toEqual(pi.contexts[0]);
      expect(resumed.runs).toEqual([]);
    });
  });

  it.each([
    ["model", { model: "acme/slow" }, { model: "acme/quick" }, ["acme/slow", "acme/quick"]],
    ["thinking level", { thinkingLevel: "low" }, { thinkingLevel: "max" }, ["low", "max"]],
  ])(
    "give no task the reply of one with another %s, though the batches differ in order",
    async (_name, first, second, choices) => {
      const batchTasks = [first, second].map((choice) => ({ ...auth, ...choice }));
      const replies = ["Tokens expire late", "Keys may collide"];
      const { pi, resume } = await finishedSession(
        [{ tasks: batchTasks }, { tasks: batchTasks.toReversed() }],
        [...replies, ...replies].map(completed),
        { extensions: [copyAsPiSavesThem()] },
      );

      const shownChoices = ["acme/slow", "acme/quick", "\\blow\\b", "\\bmax\\b"];
      for (const open of [async () => pi, resume]) {
        const shown = await open();
        await shown.toggleExpansion();
        const group = await expectOneGroup(shown, [...replies, ...replies], replies);
        const expected = [...choices, ...choices.toReversed()].flatMap((choice, index) => [choice, replies[index % 2]]);
        expect(sequence(group, [...shownChoices, ...replies])).toEqual(expected);
      }
    },
  );
});
