import { describe, expect, it, onTestFinished, vi } from "vitest";
import { completed, failed } from "./support/delegation.js";
import {
  expectOneGroup,
  gate,
  onlyGroup,
  openSavedPi,
  overlappingCalls,
  rewriteResults,
  rowsOf,
  sequence,
  shownIn,
  tasks,
  type Pi,
} from "./support/display.js";

vi.mock("../src/runner.js");

const REPLIES = ["Tokens expire late", "Totals are right", "Keys may collide"];
const REPLACEMENT = "Two findings, details withheld";
const ERROR = "Model overloaded";
const KNOWN = [REPLACEMENT, ERROR, ...REPLIES];
const HOOKS = ["tool_result", "message_end"] as const;
const batch = [{ tasks: overlappingCalls }];

type Session = Awaited<ReturnType<typeof openSavedPi>>;

const squash = (text: string) => text.replace(/[\s│├└─]+/g, "");

async function runWith(
  extension: ReturnType<typeof rewriteResults>,
  calls: Parameters<Pi["delegate"]>[0] = batch,
): Promise<Session> {
  const session = await openSavedPi({ extensions: [extension] });
  await session.pi.delegate(calls, 3);
  return session;
}

async function finishAll(pi: Pi, outcomes = REPLIES.map(completed)) {
  for (const [index, outcome] of outcomes.entries()) await pi.finish(tasks[index]!, outcome);
}

async function expectInEveryView({ pi, resume }: Session, finalized: string[], check = (_group: string) => {}) {
  for (const open of [async () => pi, resume]) {
    const shown = await open();
    for (const change of [shown.settle, shown.toggleExpansion, shown.replaceRows]) {
      await change();
      check(await expectOneGroup(shown, finalized, KNOWN));
    }
  }
}

function expectOwnReplies(group: string, replies: string[]) {
  replies.forEach((reply, index) => expect(rowsOf(tasks[index]!, group)).toContain(reply));
}

describe("results that another extension changes", { timeout: 30_000 }, () => {
  it.each(HOOKS)("keep the preview of each task when %s only copies them", async (hook) => {
    const session = await runWith(rewriteResults(hook, (text) => text));
    await finishAll(session.pi);
    await session.pi.parentReplied();

    await expectInEveryView(session, REPLIES, (group) => expectOwnReplies(group, REPLIES));
  });

  it.each(HOOKS)("are shown once as replaced by %s, with the status of each task but no original", async (hook) => {
    const session = await runWith(rewriteResults(hook, () => REPLACEMENT));
    const [auth, billing, cache] = REPLIES.map(completed);
    await finishAll(session.pi, [auth!, { ...failed(ERROR), partialOutput: billing!.output! }, cache!]);
    await session.pi.parentReplied();

    await expectInEveryView(session, [REPLACEMENT], (group) => {
      expect(rowsOf("Review auth", group)).toMatch(/completed|✓/);
      expect(rowsOf("Review billing", group)).toMatch(/failed|✗/);
      expect(rowsOf("Review cache", group)).toMatch(/completed|✓/);
    });
  });

  it("replace the preview of a single call, next to the unchanged ones of other calls", async () => {
    const change = (text: string) => text.replace(REPLIES[0]!, REPLACEMENT);
    const session = await runWith(rewriteResults("message_end", change), overlappingCalls);
    await finishAll(session.pi);
    await session.pi.parentReplied();

    const finalized = [REPLACEMENT, ...REPLIES.slice(1)];
    await expectInEveryView(session, finalized, (group) => expectOwnReplies(group, finalized));
  });

  it.each(HOOKS)("are never shown as those of another task when %s reorders them", async (hook) => {
    const reverse = (text: string) => JSON.stringify((JSON.parse(text) as unknown[]).toReversed());
    const session = await runWith(rewriteResults(hook, reverse));
    await finishAll(session.pi);
    await session.pi.parentReplied();
    const entries = REPLIES.map((output) => ({ agent: "scout", status: "completed", output }));
    const combined = squash(reverse(JSON.stringify(entries)));

    for (const open of [async () => session.pi, session.resume]) {
      const shown = await open();
      await shown.toggleExpansion();
      const group = await onlyGroup(shown);
      expect(sequence(group, REPLIES).toSorted()).toEqual(REPLIES.toSorted());
      REPLIES.forEach((reply, index) => {
        const ownRows = squash(rowsOf(tasks[index]!, group)).replace(combined, "");
        const others = REPLIES.filter((other) => other !== reply);
        expect(others.filter((other) => ownRows.includes(squash(other)))).toEqual([]);
      });
    }
  });

  it.each([
    ["a batch", batch],
    ["single calls", overlappingCalls],
  ])("show the error of a failed task once when text is added to %s", async (_name, calls) => {
    const session = await runWith(
      rewriteResults("tool_result", (text) => `${text}\nChecked by policy`),
      calls,
    );
    await finishAll(session.pi, [completed(REPLIES[0]!), failed(ERROR), completed(REPLIES[2]!)]);
    await session.pi.parentReplied();

    for (const open of [async () => session.pi, session.resume]) {
      const shown = await open();
      await shown.toggleExpansion();
      const group = await expectOneGroup(shown, [REPLIES[0]!, ERROR, REPLIES[2]!], KNOWN);
      expect(sequence(group, ["Checked by policy"])).toHaveLength(calls.length);
    }
  });

  it("stay hidden while their replacement is delayed, however Pi redraws them, and then appear once", async () => {
    const replacement = gate();
    const session = await runWith(rewriteResults("message_end", () => REPLACEMENT, replacement.opened));
    onTestFinished(replacement.open);
    const { pi } = session;
    await finishAll(pi);

    for (const redraw of [pi.settle, pi.toggleExpansion, pi.replaceRows, pi.toggleExpansion]) {
      await redraw();
      expect(await shownIn(pi, KNOWN)).toEqual([]);
    }

    replacement.open();
    await pi.parentReplied();
    await expectInEveryView(session, [REPLACEMENT]);
  });
});
