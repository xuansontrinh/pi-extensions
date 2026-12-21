import { describe, expect, it } from "vitest";
import { createEventParser } from "../src/events.js";
import { agentEnd, assistantEnd, jsonl, settled } from "./support/pi-events.js";
import { cancelOnceReady, runToEnd } from "./support/run-agent.js";
import { standInPi, type Step } from "./support/stand-in-pi.js";

const progress = (assistantMessageEvent: unknown, input: number, output: number) => ({
  type: "message_update",
  usage: { input, output, cacheRead: 0, cacheWrite: 0, totalTokens: input + output, cost: { total: 0.5 } },
  assistantMessageEvent,
});

const delta = (text: string, input: number, output: number) =>
  progress({ type: "text_delta", contentIndex: 0, delta: text }, input, output);

const privateReasoning = progress({ type: "thinking_delta", contentIndex: 0, delta: "private" }, 50, 1);

const overloaded = { stopReason: "error", errorMessage: "529 overloaded" };

const zeroUsage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const malformedRecords = [
  ["a message_end without a message", { type: "message_end" }],
  ["a message_end whose message is not a record", { type: "message_end", message: "text" }],
  ["a message_end whose message has no role", { type: "message_end", message: { content: [] } }],
  ["a content part that is null", assistantEnd("x", { content: [null] })],
  ["a content part without a type", assistantEnd("x", { content: [{ text: "x" }] })],
  ["content that is not a list", assistantEnd("x", { content: "text" })],
  ["a text part without text", assistantEnd("x", { content: [{ type: "text" }] })],
  ["non-numeric usage", assistantEnd("x", { usage: { input: "ten" } })],
] as const;

describe("runAgent attempts", () => {
  it.each([
    ["without finishing", [] as Step[]],
    ["and settling without a message", [{ stdout: jsonl(agentEnd(), settled()) }] as Step[]],
  ])("a stream that starts after a settled reply cannot succeed with the earlier answer, %s", async (_name, tail) => {
    const result = await runToEnd([
      { stdout: jsonl(assistantEnd("First answer"), agentEnd(), settled(), delta("Second", 100, 2)) },
      ...tail,
    ]);

    expect(result).toMatchObject({ status: "failed", partialOutput: "Second" });
    expect(result.output).toBeUndefined();
  });

  it.each(["stop", "error"])(
    "an empty retry cannot reuse an earlier answer that stopped with %s",
    async (stopReason) => {
      const result = await runToEnd([
        {
          stdout: jsonl(
            assistantEnd("Earlier answer", { ...overloaded, stopReason }),
            agentEnd(true),
            assistantEnd(""),
            agentEnd(),
            settled(),
          ),
        },
      ]);

      expect(result.status).toBe("failed");
      expect(result.output).toBeUndefined();
      expect(result.partialOutput).toBeUndefined();
      expect(result.error).toMatch(/empty/i);
    },
  );

  it("a retry that produced no text drops the earlier attempt's text when the child fails", async () => {
    const result = await runToEnd([
      { stdout: jsonl(assistantEnd("Earlier attempt", overloaded), agentEnd(true), privateReasoning) },
      { exit: 1 },
    ]);

    expect(result.status).toBe("failed");
    expect(result.partialOutput).toBeUndefined();
  });

  it("a retry that produced no text drops the earlier attempt's text when cancelled", async () => {
    const standIn = await standInPi([
      { stdout: jsonl(assistantEnd("Earlier attempt", overloaded), agentEnd(true), privateReasoning) },
      { ready: true },
      { hang: true },
    ]);

    const result = await cancelOnceReady(standIn);

    expect(result.status).toBe("cancelled");
    expect(result.partialOutput).toBeUndefined();
  });

  it.each(["stop", "error"])(
    "a retry that settles without any replacement message cannot reuse an earlier answer that stopped with %s",
    async (stopReason) => {
      const result = await runToEnd([
        {
          stdout: jsonl(
            assistantEnd("Earlier answer", { ...overloaded, stopReason }),
            agentEnd(true),
            { type: "agent_start" },
            agentEnd(),
            settled(),
          ),
        },
      ]);

      expect(result.status).toBe("failed");
      expect(result.output).toBeUndefined();
      expect(result.partialOutput).toBeUndefined();
      expect(result.error).toEqual(expect.any(String));
    },
  );

  it("keeps the streamed text and latest cumulative usage of the final attempt when its error reports empty text and zero usage", async () => {
    const result = await runToEnd([
      {
        stdout: jsonl(
          assistantEnd("Earlier attempt", overloaded),
          agentEnd(true),
          delta("Hel", 100, 1),
          delta("lo", 100, 2),
          assistantEnd("", { stopReason: "error", errorMessage: "connection reset", usage: zeroUsage }),
          agentEnd(),
          settled(),
        ),
      },
    ]);

    expect(result).toMatchObject({ status: "failed", partialOutput: "Hello" });
    expect(result.error).toContain("connection reset");
    expect(result.output).toBeUndefined();
    expect(result.usage).toMatchObject({ input: 110, output: 7 });
    expect(result.usage.cost).toBeCloseTo(0.51);
  });

  it("counts every attempt once without double-counting cumulative updates", async () => {
    const result = await runToEnd([
      {
        stdout: jsonl(
          delta("Dra", 100, 1),
          delta("ft", 100, 3),
          assistantEnd("Draft", overloaded),
          agentEnd(true),
          delta("Recovered", 200, 2),
          assistantEnd("Recovered reply"),
          agentEnd(),
          settled(),
        ),
      },
    ]);

    expect(result).toMatchObject({
      status: "completed",
      output: "Recovered reply",
      usage: { input: 20, output: 10, turns: 2 },
    });
    expect(result.usage.cost).toBeCloseTo(0.02);
  });

  it("counts the interrupted attempt's latest cumulative report once after earlier completed turns", async () => {
    const result = await runToEnd([
      {
        stdout: jsonl(assistantEnd("First", { stopReason: "toolUse" }), delta("Sec", 100, 1), delta("ond", 100, 3)),
      },
      { exit: 1 },
    ]);

    expect(result).toMatchObject({ status: "failed", usage: { input: 110, output: 8, turns: 1 } });
  });
});

describe("runAgent malformed message records", () => {
  it.each(malformedRecords)("fails instead of returning the earlier answer after %s", async (_name, record) => {
    const result = await runToEnd([{ stdout: jsonl(assistantEnd("Earlier answer"), record, agentEnd(), settled()) }]);

    expect(result.status).toBe("failed");
    expect(result.output).toBeUndefined();
    expect(result.error).toMatch(/malformed/i);
  });
});

describe("createEventParser message records", () => {
  const parse = (...records: unknown[]) => createEventParser().write(Buffer.from(jsonl(...records)));

  it.each(malformedRecords)("reports %s as malformed", (_name, record) => {
    expect(parse(record)).toEqual([{ type: "malformed", line: JSON.stringify(record) }]);
  });

  it.each(["user", "toolResult"])("ignores a well-formed %s message", (role) => {
    expect(parse({ type: "message_end", message: { role, content: [{ type: "text", text: "x" }] } })).toEqual([]);
  });
});
