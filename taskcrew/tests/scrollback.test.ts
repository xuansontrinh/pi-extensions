import { describe, expect, it, onTestFinished, vi } from "vitest";
import { dispatchRuns, inspectFirstTask } from "./support/activity.js";
import {
  answerTo,
  EXPAND,
  expectOneGroup,
  gate,
  LARGE,
  onlyGroup,
  openPi,
  PARENT_REPLY,
  scout,
  sequence,
  shownIn,
  SMALL,
  tasks,
  type Pi,
} from "./support/display.js";
import { KEYS, scoutHome } from "./support/inspection.js";

vi.mock("../src/runner.js");

const BACKSPACE = "\x7f";
/** The last one has room for two rows per task on the board. */
const SIZES = [LARGE, SMALL, { columns: 40, rows: 30 }];
const answers = tasks.map(answerTo);
const lines = Array.from({ length: 80 }, (_, index) => `Earlier line ${index + 10}`);

async function delegateMidConversation(size: typeof LARGE) {
  const pi = await openPi(await scoutHome({ subagentExecution: "foreground" }), { size });
  await pi.note(...lines.slice(0, 40));
  await pi.delegate([{ tasks: tasks.slice(0, 2).map(scout) }, ...tasks.slice(2).map(scout)], 4);
  dispatchRuns(pi);
  // Pushes the labels of the calls off-screen, where Pi can only redraw them by clearing the scrollback.
  await pi.note(...lines.slice(40));
  return pi;
}

async function finishOutOfOrder(pi: Pi) {
  for (const task of tasks) await pi.report(task, "grep");
  await pi.report("Review billing");
  for (const task of tasks.toReversed()) await pi.finish(task);
  await pi.parentReplied();
}

async function expectGroupedAnswers(pi: Pi) {
  await onlyGroup(pi);
  await pi.toggleExpansion();
  await expectOneGroup(pi, answers);
}

describe("terminal scrollback in regular mode", { timeout: 20_000 }, () => {
  it("keeps a late dispatch out of scrollback until a taller viewport redraws the original row", async () => {
    const pi = await openPi(await scoutHome({ subagentExecution: "foreground" }), { size: SMALL });
    pi.hideSpinner();
    await pi.delegate([scout("Review auth")]);
    await pi.note(...lines.slice(0, 10));
    expect(pi.history()).toContain("Preparing crew member scout #1");
    expect(pi.screen()).not.toContain("Preparing crew member");

    dispatchRuns(pi);
    await pi.report("Review auth", "grep");
    await vi.waitFor(() => expect(pi.screen()).toMatch(/#1 ▶ Running +Crew scout/));
    expect(pi.scrollbackClears()).toBe(0);
    pi.resize({ ...SMALL, rows: 40 });
    await vi.waitFor(() => expect(pi.screen()).toContain("Dispatched crew member scout #1"));
    expect(pi.screen()).toContain("▶ grep");
    expect(pi.screen()).not.toContain("Preparing crew member");
    await pi.finish("Review auth");
    await pi.parentReplied();
    await expectOneGroup(pi, [answerTo("Review auth")]);
  });

  it.each(SIZES)("survives overlapping calls that are never inspected at $columns×$rows", async (size) => {
    const pi = await delegateMidConversation(size);
    await finishOutOfOrder(pi);
    await pi.ask("Carry on.");

    expect(pi.scrollbackClears()).toBe(0);
    expect(sequence(pi.history(), [...lines, PARENT_REPLY])).toEqual([...lines, PARENT_REPLY, PARENT_REPLY]);
    await expectGroupedAnswers(pi);
  });

  it.each(SIZES)("survives inspecting the tasks while they finish at $columns×$rows", async (size) => {
    const pi = await delegateMidConversation(size);
    const close = await inspectFirstTask(pi);
    const backHint = size === LARGE ? "Esc/Ctrl+C Back" : "Esc Back";
    expect(pi.screen()).toContain(backHint);

    for (const key of [KEYS.right, KEYS.pageUp, KEYS.pageDown, KEYS.left]) pi.press(key);
    await finishOutOfOrder(pi);
    await close();
    expect(pi.screen()).not.toContain(backHint);
    await pi.ask("Carry on.");

    expect(pi.scrollbackClears()).toBe(0);
    expect(sequence(pi.history(), lines)).toEqual(lines);
    await expectGroupedAnswers(pi);
  });

  it("loses no more to typing /taskcrew on a small screen with live progress than without", async () => {
    const pi = await delegateMidConversation(SMALL);
    pi.hideSpinner();
    async function clearsWhileTyping(betweenKeys: (typed: number) => Promise<void>) {
      const before = pi.scrollbackClears();
      for (const [index, key] of [..."/taskcrew"].entries()) {
        pi.press(key);
        await pi.settle();
        await betweenKeys(index);
      }
      expect(pi.screen()).toContain("→ taskcrew");
      const clears = pi.scrollbackClears() - before;
      for (const _key of "/taskcrew") pi.press(BACKSPACE);
      await pi.settle();
      return clears;
    }

    expect((await pi.panes()).live).toContain("running");
    const withProgress = await clearsWhileTyping((typed) =>
      pi.report(tasks[typed % tasks.length]!, typed % 2 ? "grep" : "find"),
    );
    await finishOutOfOrder(pi);

    const thinking = gate();
    const asked = pi.ask("Carry on.", thinking.opened);
    onTestFinished(thinking.open);
    const withoutProgress = await clearsWhileTyping(pi.settle);
    thinking.open();
    await asked;

    expect(withProgress).toBeLessThanOrEqual(withoutProgress);
    await expectGroupedAnswers(pi);
  });

  it.each<[string, (pi: Pi) => unknown]>([
    ["resizing", (pi) => pi.resize(pi.terminal.rows === SMALL.rows ? LARGE : SMALL)],
    ["changing the theme", (pi) => pi.theme("light")],
    ["expanding", (pi) => pi.press(EXPAND)],
  ])("may be lost by %s, but results stay complete and in order", async (_action, redraw) => {
    const pi = await delegateMidConversation(SMALL);
    await pi.finish("Review docs");
    redraw(pi);
    await pi.settle();
    expect(await shownIn(pi, answers)).toEqual([]);

    for (const task of tasks.slice(0, 3)) await pi.finish(task);
    await pi.parentReplied();
    redraw(pi);
    await pi.settle();
    await expectGroupedAnswers(pi);
  });
});
