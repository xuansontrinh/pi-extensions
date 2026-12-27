import { describe, expect, it, vi } from "vitest";
import { createExecutionState } from "../src/execution-state.js";
import { OUTCOMES_ENTRY } from "../src/transcript.js";
import { inspectFirstTask } from "./support/activity.js";
import { changeDetails, onlyGroup, openSavedPi, scout, sequence, type Pi } from "./support/display.js";
import { KEYS } from "./support/inspection.js";
import { parse } from "./support/parse-events.js";
import { agentEnd, assistantEnd, jsonl, settled } from "./support/pi-events.js";
import { standInPi } from "./support/stand-in-pi.js";

vi.mock("../src/runner.js");
const { runAgent } = await vi.importActual<typeof import("../src/runner.js")>("../src/runner.js");

const reviews = [{ ...scout("Review auth"), thinkingLevel: "low" }, scout("Review billing")];
const requested = ["low", "high"];
const reported = ["minimal", "off"];
const levelsIn = (text: string) => sequence(text, ["thinking \\w+", "unavailable"]);
const shown = (levels: string[]) => levels.map((level) => `thinking ${level}`);

/** Runs a child for a task that has started, but leaves it to the caller to finish the task. */
async function runChild(pi: Pi, index: number) {
  const events = [assistantEnd("Notes", { thinkingLevel: reported[index] }), agentEnd(), settled()];
  const child = await standInPi([{ stdout: jsonl({ type: "agent_start" }, ...events) }]);
  const { options } = pi.runs[index]!;
  const result = await runAgent({ ...options, pi: child.pi });
  return { result, args: (await child.readInvocation()).args };
}

async function inspectedLevels(pi: Pi) {
  await pi.settle();
  const first = levelsIn(pi.screen());
  pi.press(KEYS.right);
  await pi.settle();
  const second = levelsIn(pi.screen());
  pi.press(KEYS.left);
  return [...first, ...second];
}

describe("the thinking level that a child reports", { timeout: 30_000 }, () => {
  it.each([
    ["single calls", reviews],
    ["a batch", [{ tasks: reviews }]],
  ])("replaces the requested one of %s in the inspector and the results, but not in the request", async (_, calls) => {
    const { pi, sessionManager, resume } = await openSavedPi();
    await pi.delegate(calls, 2);
    const close = await inspectFirstTask(pi);
    expect(await inspectedLevels(pi)).toEqual(shown(requested));

    const children = [await runChild(pi, 0), await runChild(pi, 1)];

    expect(await inspectedLevels(pi)).toEqual(shown(reported));
    for (const [index, { args }] of children.entries()) {
      expect(args.join(" ")).toContain(`--model acme/fast --thinking ${requested[index]}`);
    }
    for (const [index, { result }] of children.entries()) pi.runs[index]!.finish(result);
    await pi.parentReplied();
    expect(await inspectedLevels(pi)).toEqual(shown(reported));
    await close();
    expect(levelsIn(await onlyGroup(pi))).toEqual(shown(reported));
    const resumed = await resume();
    await resumed.toggleExpansion();
    expect(levelsIn(await onlyGroup(resumed))).toEqual(shown(reported));

    const records = sessionManager
      .getEntries()
      .flatMap((entry) => (entry.type === "custom" && entry.customType === OUTCOMES_ENTRY ? [entry.data as any] : []));
    const tasks = records.flatMap(({ outcomes }) => outcomes.tasks);
    expect(tasks.map(({ thinkingLevel }) => thinkingLevel)).toEqual(requested);
  });

  it.each<[string, Parameters<typeof changeDetails>[1]]>([
    ["removes the details", () => undefined],
    [
      "changes the level in the details",
      (details) => ({
        ...details,
        tasks: details.tasks.map((task: object) => ({ ...task, reportedThinkingLevel: "max" })),
      }),
    ],
  ])("is still shown when another extension %s", async (_name, change) => {
    const { pi, resume } = await openSavedPi({ extensions: [changeDetails("message_end", change)] });
    await pi.delegate(reviews.slice(0, 1));
    pi.runs[0]!.finish((await runChild(pi, 0)).result);
    await pi.parentReplied();

    expect(levelsIn(await onlyGroup(pi))).toEqual(["thinking minimal"]);
    expect(levelsIn(await onlyGroup(await resume()))).toEqual(["thinking minimal"]);
  });

  it("is that of the latest response that names a known one", () => {
    const state = createExecutionState();
    const levels = [undefined, "high", "low", undefined, "extreme", 3].map((thinkingLevel) => {
      state.apply(parse(assistantEnd("Notes", { thinkingLevel })));
      return state.reportedThinkingLevel();
    });

    expect(levels).toEqual([undefined, "high", "low", "low", "low", "low"]);
    state.apply(parse(agentEnd(), settled()));
    expect(state.result()).toEqual({ output: "Notes" });
  });
});
