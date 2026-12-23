import { describe, expect, it } from "vitest";
import { createExecutionState } from "../src/execution-state.js";

const names = (count: number) => Array.from({ length: count }, (_, index) => `tool-${index}`);

function started(ids: string[]) {
  const state = createExecutionState();
  state.apply(ids.map((id) => ({ type: "tool_start", id, name: id, args: {} })));
  return {
    finish: (finished: string[]) =>
      state.apply(finished.map((id) => ({ type: "tool_end", id, name: id, isError: false }))),
    running: () => state.tools().flatMap(({ name, state }) => (state === "running" ? [name] : [])),
    tools: state.tools,
  };
}

describe("activity of many concurrent tools", () => {
  it("lists every running tool, and at most 50 once they have finished", () => {
    const ids = names(60);
    const { finish, running, tools } = started(ids);
    expect(running()).toEqual(ids);

    finish(ids);

    expect(running()).toEqual([]);
    expect(tools().length).toBeGreaterThan(0);
    expect(tools().length).toBeLessThanOrEqual(50);
  });

  it.each<[string, (ids: string[]) => string[]]>([
    ["the order they started", (ids) => ids],
    ["reverse order", (ids) => ids.toReversed()],
    [
      "alternating order",
      (ids) => [...ids.filter((_, index) => index % 2), ...ids.filter((_, index) => index % 2 === 0)],
    ],
  ])("reports whichever of 51 tools is still running after the others finish in %s", (_order, arrange) => {
    const ids = names(51);
    for (const last of ids) {
      const { finish, running, tools } = started(ids);

      finish(arrange(ids.filter((id) => id !== last)));

      expect(running()).toEqual([last]);
      expect(tools().length).toBeLessThanOrEqual(50);
    }
  });
});
