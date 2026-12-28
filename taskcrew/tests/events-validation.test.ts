import { describe, expect, it } from "vitest";
import { malformedMessageRecords } from "./support/malformed-records.js";
import { parse, updatesReporting } from "./support/parse-events.js";
import { agentEnd, assistantEnd, toolResult, turnEnd } from "./support/pi-events.js";

const update = updatesReporting({ input: 100, output: 1, cost: { total: 0.5 } });

describe("createEventParser validation", () => {
  const malformed: ReadonlyArray<readonly [string, unknown]> = [
    ["a non-boolean agent_settled aborted", { type: "agent_settled", aborted: "true" }],
    ["a non-boolean agent_end willRetry", { ...agentEnd(), willRetry: "false" }],
    ["a text_delta without an index", update({ type: "text_delta", delta: "a" })],
    ["a text_delta with a negative index", update({ type: "text_delta", contentIndex: -1, delta: "a" })],
    ["a text_delta without text", update({ type: "text_delta", contentIndex: 0 })],
    ["an update without its event", update(undefined)],
    ["an update with invalid usage", update({ type: "text_delta", contentIndex: 0, delta: "a" }, [])],
    ["a text_delta with an unsafe index", update({ type: "text_delta", contentIndex: 2 ** 53, delta: "a" })],
    ["a turn_end without tool results", { type: "turn_end", message: assistantEnd("x").message }],
    [
      "a turn_end with a user message as a tool result",
      turnEnd(assistantEnd("x").message, toolResult({ role: "user" })),
    ],
    ...malformedMessageRecords,
  ];

  it.each(malformed)("reports %s as malformed", (_name, record) => {
    expect(parse(record)).toEqual([{ type: "malformed", line: JSON.stringify(record) }]);
  });

  it("reports a well-formed tool call block as part of an assistant message", () => {
    const toolCall = { type: "toolCall", id: "call_1", name: "bash", arguments: { command: "ls" } };

    expect(parse(assistantEnd("x", { content: [{ type: "text", text: "x" }, toolCall] }))).toMatchObject([
      { type: "assistant_message", text: "x" },
    ]);
  });

  it("reports tool progress with the id and name of the call", () => {
    expect(
      parse({ type: "tool_execution_update", toolCallId: "call_1", toolName: "bash", partialResult: { content: [] } }),
    ).toEqual([{ type: "tool_update", id: "call_1", name: "bash" }]);
  });

  it("marks only an assistant message that declares a tool call as requesting one", () => {
    const toolCall = { type: "toolCall", id: "call_1", name: "bash", arguments: {} };

    expect(parse(assistantEnd("x"), assistantEnd("x", { content: [toolCall] }))).toMatchObject([
      { type: "assistant_message" },
      { type: "assistant_message", requestsTool: true },
    ]);
    expect(parse(assistantEnd("x"))[0]).not.toHaveProperty("requestsTool");
  });

  it("reports an assistant message start but not a user one", () => {
    expect(
      parse(
        { type: "message_start", message: { role: "user", content: "Review this" } },
        { type: "message_start", message: { role: "assistant", content: [] } },
      ),
    ).toEqual([{ type: "assistant_start" }]);
  });

  it("reports every agent_start, including the first, in stream order", () => {
    expect(parse({ type: "agent_start" }, agentEnd(true), { type: "agent_start" })).toEqual([
      { type: "agent_start" },
      { type: "agent_end", willRetry: true },
      { type: "agent_start" },
    ]);
  });

  it("reports streamed text and cumulative usage", () => {
    const usage = { input: 100, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: 0.5 };

    expect(
      parse(
        update({ type: "text_delta", contentIndex: 1, delta: "Hel" }),
        update({ type: "text_end", contentIndex: 1, content: "Hello" }),
        update({ type: "thinking_delta", contentIndex: 0, delta: "private" }),
      ),
    ).toEqual([
      { type: "assistant_update", usage, text: { index: 1, value: "Hel", replace: false } },
      { type: "assistant_update", usage, text: { index: 1, value: "Hello", replace: true } },
      { type: "assistant_update", usage },
    ]);
  });
});
