import { describe, expect, it } from "vitest";
import type { SubagentEvent } from "../src/events.js";
import { distinctTools, started, type Tool } from "./support/tool-activity.js";

const READ: Tool = ["shared", "read"];
const GREP: Tool = ["shared", "grep"];
const others = distinctTools(49);

describe("concurrent tools that share an ID", () => {
  describe.each([
    ["read, then grep", [READ, GREP]],
    ["grep, then read", [GREP, READ]],
  ])("started as %s", (_order, sharing) => {
    it.each([
      ["read", GREP, READ],
      ["grep", READ, GREP],
    ])("leave the other one running among 51 when %s and the rest finish", (_name, last, first) => {
      for (const finished of [
        [first, ...others],
        [...others, first],
      ]) {
        const { finish, running, tools } = started([...sharing, ...others]);
        expect(running()).toHaveLength(51);

        finish(finished);
        expect(running()).toEqual([last[1]]);
        expect(tools().length).toBeLessThanOrEqual(50);

        finish([last]);
        expect(running()).toEqual([]);
        expect(tools().length).toBeLessThanOrEqual(50);
      }
    });
  });

  it("each keep their own outcome", () => {
    const { finish, tools } = started([READ, GREP]);

    finish([GREP], true);
    finish([READ]);

    expect(tools().toSorted((a, b) => a.name.localeCompare(b.name))).toEqual([
      { name: "grep", state: "failed" },
      { name: "read", state: "done" },
    ]);
  });

  it("are counted separately when they also share a name", () => {
    const { finish, running } = started([READ, READ]);
    expect(running()).toEqual(["read", "read"]);

    finish([READ]);
    expect(running()).toEqual(["read"]);

    finish([READ]);
    expect(running()).toEqual([]);
  });

  it("leave the reply incomplete until both have finished", () => {
    const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: 0 };
    const reply: SubagentEvent[] = [
      { type: "assistant_message", text: "All done", stopReason: "stop", usage },
      { type: "agent_end", willRetry: false },
      { type: "agent_settled", aborted: false },
    ];
    const resultAfter = (finished: Tool[]) => {
      const { apply, finish, result } = started([READ, GREP]);
      finish(finished);
      apply(reply);
      return result();
    };

    expect(resultAfter([READ, GREP])).toEqual({ output: "All done" });
    expect(resultAfter([READ])).toEqual({ error: expect.stringContaining("unfinished") });
  });
});
