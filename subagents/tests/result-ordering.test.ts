import type { TuiMode } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { completed, failed, startedTasks } from "./support/delegation.js";
import {
  answerTo,
  countsIn,
  expectOneGroup,
  gate,
  LARGE,
  openPi,
  openPiRunning,
  overlappingCalls,
  rewriteResults,
  scout,
  sequence,
  shownGroups,
  shownIn,
  SMALL,
  tasks,
  type Pi,
} from "./support/display.js";
import { KEYS, patient, scoutHome } from "./support/inspection.js";

vi.mock("../src/runner.js");

const answers = overlappingCalls.map(({ task }) => answerTo(task));

describe("results of overlapping calls", { timeout: 20_000 }, () => {
  it.each<TuiMode>(["regular", "fullscreen"])(
    "return to the parent as they finish but are shown as one group in submission order in %s mode",
    async (tuiMode) => {
      const pi = await openPiRunning(overlappingCalls, { tuiMode });
      const returned: string[] = [];
      pi.runtime.session.subscribe((event) => {
        if (event.type === "tool_execution_end") returned.push(event.toolCallId);
      });

      await pi.finish("Review cache");
      await pi.finish("Review billing");
      expect(returned).toEqual(["call-3", "call-2"]);
      expect(await shownIn(pi, answers)).toEqual([]);

      await pi.finish("Review auth");
      await pi.parentReplied();
      expect(countsIn(await expectOneGroup(pi, answers))).toContain(3);
    },
  );

  it("are shown only once every call has finished and Pi has finalized the messages", async () => {
    const finalization = gate();
    const extensions = [rewriteResults("message_end", (text) => text, finalization.opened)];
    const pi = await openPiRunning(overlappingCalls, { extensions });
    onTestFinished(finalization.open);

    for (const { task } of overlappingCalls) {
      await pi.finish(task);
      expect(await shownIn(pi, answers)).toEqual([]);
    }

    finalization.open();
    await pi.parentReplied();
    await expectOneGroup(pi, answers);
  });

  it.each<[string, string, (pi: Pi) => unknown, string]>([
    ["fails", "scout", (pi) => pi.finish("Review auth", failed("Model overloaded")), "Model overloaded"],
    [
      "is cancelled",
      "scout",
      (pi) => pi.finish("Review auth", { ...failed("Stopped early"), status: "cancelled" }),
      "Stopped early",
    ],
    ["is rejected", "ghost", () => undefined, 'Unknown agent "ghost"'],
  ])("are not blocked by an earlier call that %s", async (_outcome, agent, end, notice) => {
    const calls = [{ agent, task: "Review auth" }, ...overlappingCalls.slice(1)];
    const pi = await openPiRunning(calls, { started: agent === "scout" ? 3 : 2 });

    await pi.finish("Review cache");
    await end(pi);
    await pi.finish("Review billing");
    await pi.parentReplied();

    await expectOneGroup(pi, [notice, ...answers.slice(1)]);
  });

  it("appear once although the inspected calls are off-screen and Pi keeps redrawing", async () => {
    const pi = await openPiRunning(overlappingCalls, { size: SMALL });
    pi.command("/subagents");
    await pi.settle();
    pi.press(KEYS.escape);
    await pi.note(...Array.from({ length: 20 }, (_, index) => `Unrelated line ${index}`));

    await pi.finish("Review cache");
    await pi.finish("Review billing");
    await pi.finish("Review auth");
    await pi.parentReplied();

    // A small screen can cut the previews short, so the group is read there while expanded.
    await pi.toggleExpansion();
    await expectOneGroup(pi, answers);
    pi.resize(LARGE);
    await pi.toggleExpansion();
    await expectOneGroup(pi, answers);
    await pi.replaceRows();
    await expectOneGroup(pi, answers);
  });

  it("keep the input order within a batch and reach the parent unchanged", async () => {
    const calls = [{ tasks: overlappingCalls.slice(0, 2) }, scout("Review cache")];
    const pi = await openPiRunning(calls, { started: 3 });
    const reply = 'Answer to Review cache\n\n  { "kept": [1, 2] }\n';

    await pi.finish("Review cache", completed(reply));
    await pi.finish("Review billing");
    expect(await shownIn(pi, answers)).toEqual([]);
    await pi.finish("Review auth");
    await pi.parentReplied();

    expect(countsIn(await expectOneGroup(pi, answers))).toContain(3);
    const batch = answers.slice(0, 2).map((output) => ({ agent: "scout", status: "completed", output }));
    const replies = pi.contexts[0]!.filter(({ role }) => role === "toolResult").map(({ content }) => content);
    expect(replies).toEqual([[{ type: "text", text: JSON.stringify(batch) }], [{ type: "text", text: reply }]]);
  });

  it("form a separate group for each turn, even when a later turn uses the same call IDs", async () => {
    const [first, second] = [tasks.slice(0, 2), tasks.slice(2)];
    const pi = await openPi(await scoutHome());
    await pi.delegate(first.map(scout), 2, second.map(scout));

    for (const task of first.toReversed()) await pi.finish(task);
    await vi.waitFor(() => expect(startedTasks(pi.runs)).toHaveLength(4), patient);
    await pi.settle();
    await expectOneGroup(pi, first.map(answerTo));

    for (const task of second.toReversed()) await pi.finish(task);
    await pi.parentReplied();
    const all = tasks.map(answerTo);
    const groups = await shownGroups(pi);
    expect(groups.map((group) => sequence(group, all))).toEqual([first.map(answerTo), second.map(answerTo)]);
    expect(await shownIn(pi, all)).toEqual(all);
  });
});
