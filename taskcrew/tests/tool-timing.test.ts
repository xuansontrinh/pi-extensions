import { visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import { createExecutionState } from "../src/execution-state.js";
import { renderLive } from "../src/renderer.js";
import type { ToolActivity } from "../src/types.js";
import { inspectTasks, reportedProgress, toolEnd, toolStart } from "./support/activity.js";
import { NOW, taskView } from "./support/inspection.js";
import { parse } from "./support/parse-events.js";

/** The tools after records that were observed at the given times. */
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
