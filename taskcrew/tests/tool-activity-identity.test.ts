import { describe, expect, it } from "vitest";
import type { SubagentEvent } from "../src/events.js";
import { createExecutionState } from "../src/execution-state.js";
import { distinctTools, started, type Tool } from "./support/tool-activity.js";

const READ: Tool = ["shared", "read"];
const GREP: Tool = ["shared", "grep"];
const others = distinctTools(49);

it("the newest 50 of 60 concurrent tools are kept when they finish in reverse", () => {
  const calls = distinctTools(60);
  const { finish, tools, toolCount } = started(calls);

  for (const call of calls.toReversed()) finish([call]);

  expect(tools().map(({ name }) => name)).toEqual(calls.slice(10).map(([, name]) => name));
  expect(toolCount()).toBe(60);
});

it.each([50, 109])("a newer tool that finishes first is kept next to %i running ones", (count) => {
  const calls = distinctTools(count + 1);
  const { finish, running, tools, toolCount } = started(calls);
  const newest = `tool-${count}`;

  finish(calls.slice(-1));

  expect(running()).toHaveLength(count);
  expect(tools().at(-1)).toMatchObject({ name: newest, state: "done" });
  expect(tools({ isOver: true })).toEqual([{ name: newest, state: "done", number: count + 1 }]);
  expect(toolCount()).toBe(count + 1);
});

it("the newest 50 tools are all kept next to an older one that still runs, and once it is over", () => {
  const calls = distinctTools(61);
  const { finish, tools } = started(calls);
  const newest = calls.slice(11).map(([, name]) => name);
  finish(calls.slice(1));
  expect(tools().map(({ name }) => name)).toEqual(["tool-0", ...newest]);

  expect(tools({ isOver: true }).map(({ name }) => name)).toEqual(newest);
});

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
        expect(tools()).toHaveLength(last === sharing[0] ? 51 : 50);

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

  it("tell no details once one of the same name ends, until the results arrive in the order of the calls", () => {
    const { apply, tools } = createExecutionState();
    const call = { id: "shared", name: "read" };
    const end = (result: string): SubagentEvent => ({ type: "tool_end", ...call, isError: false, result });
    const result = (text: string): SubagentEvent => ({
      type: "tool_result",
      outcome: { ...call, isError: false, result: text },
    });
    apply(
      ["a.ts", "b.ts"].map((path) => ({ type: "tool_start", ...call, args: { path } })),
      1000,
    );

    apply([end("Text of b")], 2000);
    expect(tools()).toEqual([
      { name: "read", state: "done" },
      { name: "read", state: "running" },
    ]);

    apply([end("Text of a")], 3000);
    expect(tools()).toEqual([
      { name: "read", state: "done" },
      { name: "read", state: "done" },
    ]);

    apply([result("Text of a"), result("Text of b")], 4000);
    expect(tools()).toEqual([
      { name: "read", state: "done", label: "Read a.ts", args: expect.stringContaining("a.ts"), result: "Text of a" },
      { name: "read", state: "done", label: "Read b.ts", args: expect.stringContaining("b.ts"), result: "Text of b" },
    ]);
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
