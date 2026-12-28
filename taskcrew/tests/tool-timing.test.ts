import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import { createExecutionState } from "../src/execution-state.js";
import { renderLive, type TaskView } from "../src/renderer.js";
import type { ToolActivity } from "../src/types.js";
import {
  inspectTasks,
  progressWhileRunning,
  reportedProgress,
  taskSurfaces,
  toolEnd,
  toolStart,
} from "./support/activity.js";
import { NOW, patient, taskView } from "./support/inspection.js";
import { parse } from "./support/parse-events.js";
import { resultFor, savedHistory } from "./support/saved-child.js";

function toolsAfter(...observed: [record: unknown, at?: number][]): ToolActivity[] {
  const state = createExecutionState();
  for (const [record, at] of observed) state.apply(parse(record), at);
  return state.tools();
}

const rowOf = (name: string, tools: ToolActivity[], width = 100) =>
  inspectTasks([taskView({ tools })], { width })
    .screen()
    .split("\n")
    .find((row) => row.includes(name))
    ?.trimEnd();

describe("the elapsed time of a tool call in the inspector", () => {
  it.each([
    ["finished", false, "✓"],
    ["failed", true, "✗"],
  ])("is that between its observed start and end once it has %s", (_state, isError, mark) => {
    const start = NOW - 200_000;
    const tools = toolsAfter([toolStart("a", "deploy"), start], [toolEnd("a", "deploy", "", isError), start + 65_000]);

    const row = rowOf("deploy", tools);
    expect(row).toMatch(new RegExp(`^› 1\\. ▸ ${mark} deploy +1m 5s$`));
    expect(visibleWidth(row!)).toBeGreaterThanOrEqual(99);
  });

  it("grows while the call runs", () => {
    const tools = toolsAfter([toolStart("a", "deploy"), NOW - 12_000]);

    expect(rowOf("deploy", tools)).toMatch(/^› 1\. ▸ ▶ deploy +12s$/);
  });

  it("is measured for each of the calls that run at once", () => {
    const tools = toolsAfter(
      [toolStart("a", "deploy"), NOW - 30_000],
      [toolStart("b", "publish"), NOW - 20_000],
      [toolEnd("b", "publish"), NOW - 15_000],
    );

    expect(rowOf("deploy", tools)).toMatch(/1\. ▸ ▶ deploy +30s$/);
    expect(rowOf("publish", tools)).toMatch(/2\. ▸ ✓ publish +5s$/);
  });

  it.each<[string, Parameters<typeof toolsAfter>]>([
    ["its start was not observed", [[toolEnd("a", "deploy"), NOW]]],
    ["it is not known when the events were observed", [[toolStart("a", "deploy")], [toolEnd("a", "deploy")]]],
  ])("is left out when %s", (_reason, observed) => {
    expect(rowOf("deploy", toolsAfter(...observed))).toBe("› 1. ▸ ✓ deploy");
  });

  it("stays in sight next to a long name, but makes way for the name in a very narrow terminal", () => {
    const tools = toolsAfter([toolStart("a", "deploy".repeat(20)), NOW - 125_000]);

    expect(rowOf("deploy", tools, 40)).toMatch(/▶ deploydeploy.* 2m 5s$/);
    expect(rowOf("dep", tools, 14)).toMatch(/▶ dep(?!.*\ds$)/);
    for (let width = 5; width <= 40; width++) {
      const { inspector } = inspectTasks([taskView({ tools })], { width });
      for (const row of inspector.render(width)) expect(visibleWidth(row)).toBeLessThanOrEqual(width);
    }
  });
});

describe("the elapsed time of a saved tool call in the inspector", () => {
  /** Inspects a completed task whose child called `deploy` and then `publish`, once that has been read. */
  async function savedRows(
    deployed: Record<string, unknown>,
    published: Record<string, unknown> = {},
    view: Partial<TaskView> = {},
  ) {
    const calls = ["deploy", "publish"].map((name) => fauxToolCall(name, {}, { id: name }));
    const { file } = await savedHistory(
      fauxAssistantMessage(calls, { stopReason: "toolUse" }),
      resultFor("deploy", "deploy", deployed),
      resultFor("publish", "publish", published),
      fauxAssistantMessage("Done."),
    );
    const history = { file, startedAt: NOW };
    const { screen } = inspectTasks([taskView({ status: "completed", output: "Done.", history, ...view })]);
    await vi.waitFor(() => expect(screen()).toContain("deploy"), patient);
    return screen()
      .split("\n")
      .filter((row) => /^[› ] +\d+\. /.test(row))
      .map((row) => row.trimEnd());
  }

  it("is what Pi measured, also for a failed call", async () => {
    expect(await savedRows({ durationMs: 65_000 }, { durationMs: 7400, isError: true })).toEqual([
      expect.stringMatching(/1\. ▸ ✓ deploy +1m 5s$/),
      expect.stringMatching(/2\. ▸ ✗ publish +7s$/),
    ]);
  });

  it("is what Pi measured for each call that another tool made", async () => {
    const nested = [
      { id: "deploy/1", name: "build", arguments: {}, status: "ok", durationMs: 4000 },
      { id: "deploy/2", name: "upload", arguments: {}, status: "error", error: "Refused", durationMs: 61_000 },
    ];

    expect(await savedRows({ nestedCalls: { calls: nested, complete: true } })).toEqual([
      expect.stringMatching(/✓ deploy$/),
      expect.stringMatching(/✓ publish$/),
      expect.stringMatching(/✓ build +4s$/),
      expect.stringMatching(/✗ upload +1m 1s$/),
    ]);
  });

  it.each([undefined, null, -5000, "65000"])("is left out if Pi saved %j for it", async (durationMs) => {
    expect((await savedRows({ durationMs }))[0]).toMatch(/1\. ▸ ✓ deploy$/);
  });

  it.each<[string, Partial<ToolActivity>, string]>([
    ["is what the parent measured, if it did", { startedAt: NOW - 30_000, endedAt: NOW - 10_000 }, "20s"],
    ["is what Pi measured, if the parent did not", {}, "7s"],
  ])("%s, for a call that is still in memory", async (_whose, measured, time) => {
    const tools: ToolActivity[] = [{ name: "publish", state: "done", number: 2, ...measured }];

    const rows = await savedRows({ durationMs: 65_000 }, { durationMs: 7000 }, { tools, toolCount: 2 });

    expect(rows).toEqual([
      expect.stringMatching(/1\. ▸ ✓ deploy +1m 5s$/),
      expect.stringMatching(new RegExp(`2\\. ▸ ✓ publish +${time}$`)),
    ]);
  });
});

it.each(Object.entries(taskSurfaces))("the %s names the last tool call without its time", async (_surface, show) => {
  const progress = await progressWhileRunning(toolStart("a", "deploy"), toolEnd("a", "deploy"));

  const shown = show([taskView(progress)], { width: 120 }).join("\n");

  expect(shown).toMatch(/✓ deploy +1 call$/m);
});

it("the live board does not show how long a tool call takes", () => {
  const board = (tools: ToolActivity[]) => renderLive([taskView({ tools })], { now: NOW, rows: 10, width: 100 });

  expect(board(toolsAfter([toolStart("a", "deploy"), NOW - 12_000]))).toEqual(
    board(toolsAfter([toolStart("a", "deploy")])),
  );
});

it("the runner times calls by its own clock", async () => {
  const before = Date.now();

  const { tools } = await reportedProgress(toolStart("a", "deploy"), toolEnd("a", "deploy"));

  const { startedAt, endedAt } = tools[0]!;
  expect(startedAt).toBeGreaterThanOrEqual(before);
  expect(endedAt).toBeGreaterThanOrEqual(startedAt!);
  expect(endedAt).toBeLessThanOrEqual(Date.now());
});
