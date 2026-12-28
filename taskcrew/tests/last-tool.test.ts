import { expect, it } from "vitest";
import type { SubagentEvent, ToolOutcome } from "../src/events.js";
import { createExecutionState } from "../src/execution-state.js";
import { renderLive } from "../src/renderer.js";
import { inspectTasks } from "./support/activity.js";
import { NOW, taskView } from "./support/inspection.js";
import { boardRows, namingTheme, styleOf, taskBlocks } from "./support/layout.js";

const start = (path: string): SubagentEvent => ({ type: "tool_start", id: "shared", name: "read", args: { path } });
const outcome = (isError: boolean): ToolOutcome => ({ id: "shared", name: "read", isError });

it("the last call to end keeps its outcome once the results tell which of two with the same ID failed", () => {
  const { apply, lastTool, tools } = createExecutionState();
  apply([start("a.ts"), start("b.ts")]);
  apply([
    { type: "tool_end", ...outcome(true) },
    { type: "tool_end", ...outcome(false) },
  ]);

  apply([
    { type: "tool_result", outcome: outcome(false) },
    { type: "tool_result", outcome: outcome(true) },
  ]);

  expect(tools().map(({ state }) => state)).toEqual(["done", "failed"]);
  expect(lastTool()).toEqual({ name: "read", state: "done" });
});

it.each([
  ["▶", "running", "accent"],
  ["✓", "done", "success"],
  ["✗", "failed", "error"],
] as const)("the symbol %s of a tool has one color on the board, in the list and in the inspector", (...testCase) => {
  const [symbol, state, color] = testCase;
  const lastTool = { name: "grep", state };
  const view = taskView({ title: "Token expiry", tools: [lastTool], ...(state !== "running" && { lastTool }) });
  const { inspector } = inspectTasks([view], { theme: namingTheme });

  for (const width of [100, 50]) {
    const written = [renderLive([view], { now: NOW, rows: 12, width, theme: namingTheme }), inspector.render(width)];
    inspector.handleInput("l");
    written.push(inspector.render(width));
    inspector.handleInput("\r");

    for (const rows of written) expect(styleOf(`${symbol} grep`, rows.join("\n"))?.color).toBe(color);
    for (const rows of [written[0]!, written[2]!]) {
      expect(styleOf("grep", rows.join("\n"))?.color).toBe("text");
      expect(styleOf("▶ Running", rows.join("\n"))?.color).toBe("accent");
    }
  }
});

it("a task whose only call was dropped by a retry is not said to wait for its first activity", () => {
  const { apply, lastTool, tools, toolCount } = createExecutionState();
  apply([start("a.ts"), { type: "agent_start" }]);
  expect([tools(), lastTool(), toolCount()]).toEqual([[], undefined, 1]);

  const blocks = taskBlocks(boardRows([taskView({ tools: tools(), toolCount: toolCount() })]));

  expect(blocks).toEqual([[expect.stringMatching(/ 1 call$/)]]);
  expect(blocks[0]![0]).not.toContain("Waiting");
});
