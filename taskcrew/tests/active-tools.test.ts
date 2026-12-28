import { describe, expect, it } from "vitest";
import { distinctTools, started, type Tool } from "./support/tool-activity.js";

describe("activity of many concurrent tools", () => {
  it("lists every running tool, and at most 50 once they have finished", () => {
    const all = distinctTools(60);
    const { finish, running, tools } = started(all);
    expect(running()).toEqual(all.map(([, name]) => name));

    finish(all);

    expect(running()).toEqual([]);
    expect(tools().length).toBeGreaterThan(0);
    expect(tools().length).toBeLessThanOrEqual(50);
  });

  it.each<[string, (tools: Tool[]) => Tool[]]>([
    ["the order they started", (all) => all],
    ["reverse order", (all) => all.toReversed()],
    [
      "alternating order",
      (all) => [...all.filter((_, index) => index % 2), ...all.filter((_, index) => index % 2 === 0)],
    ],
  ])("reports whichever of 51 tools is still running after the others finish in %s", (_order, arrange) => {
    const all = distinctTools(51);
    for (const last of all) {
      const { finish, running, tools } = started(all);

      finish(arrange(all.filter((tool) => tool !== last)));

      expect(running()).toEqual([last[1]]);
      expect(tools()).toHaveLength(last === all[0] ? 51 : 50);
    }
  });
});
