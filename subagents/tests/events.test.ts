import { describe, expect, it } from "vitest";
import { createEventParser } from "../src/events.js";
import { agentEnd, assistantEnd, jsonl, sessionHeader, settled } from "./support/pi-events.js";

function parse(chunks: Uint8Array[]) {
  const parser = createEventParser();
  return [...chunks.flatMap((chunk) => parser.write(chunk)), ...parser.end()];
}

const toolStart = { type: "tool_execution_start", toolCallId: "call_1", toolName: "bash", args: { command: "ls" } };
const toolEnd = {
  type: "tool_execution_end",
  toolCallId: "call_1",
  toolName: "bash",
  result: { content: [{ type: "text", text: "a.txt" }] },
  isError: false,
};
const reply = "héllo 😀 世界 a b";
const stream = jsonl(
  sessionHeader,
  { type: "agent_start" },
  { type: "message_end", message: { role: "user", content: "Review this" } },
  toolStart,
  toolEnd,
  assistantEnd(reply, {
    content: [
      { type: "thinking", thinking: "private reasoning" },
      { type: "text", text: reply },
    ],
  }),
  agentEnd(),
  settled(),
);
const expectedEvents = [
  { type: "agent_start" },
  { type: "tool_start", id: "call_1", name: "bash", args: { command: "ls" } },
  { type: "tool_end", id: "call_1", name: "bash", isError: false, result: "a.txt" },
  {
    type: "assistant_message",
    text: reply,
    model: "stand-in-model",
    stopReason: "stop",
    usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: 0.01 },
  },
  { type: "agent_end", willRetry: false },
  { type: "agent_settled", aborted: false },
];

describe("createEventParser", () => {
  it("turns a stream into tool activity, assistant messages with usage and agent lifecycle events", () => {
    expect(parse([Buffer.from(stream)])).toEqual(expectedEvents);
  });

  it("gives the same events however the stream is split, including inside lines and multibyte characters", () => {
    const bytes = Buffer.from(stream);
    for (let split = 1; split < bytes.length; split++) {
      expect(parse([bytes.subarray(0, split), bytes.subarray(split)]), `split at byte ${split}`).toEqual(
        expectedEvents,
      );
    }
  });

  it("parses a stream delivered one byte at a time", () => {
    const bytes = Buffer.from(stream);
    expect(parse(Array.from(bytes, (_, index) => bytes.subarray(index, index + 1)))).toEqual(expectedEvents);
  });

  it("reports the first agent_start before any assistant or tool event", () => {
    const events = parse([Buffer.from(jsonl({ type: "agent_start" }, toolStart, assistantEnd("done")))]);

    expect(events.map((event) => event.type)).toEqual(["agent_start", "tool_start", "assistant_message"]);
  });

  it("reports every agent_start once, in stream order, across retries", () => {
    const events = parse([
      Buffer.from(
        jsonl(
          { type: "agent_start" },
          assistantEnd("", { stopReason: "error", errorMessage: "529 overloaded" }),
          agentEnd(true),
          { type: "agent_start" },
          assistantEnd("done"),
          agentEnd(),
          settled(),
        ),
      ),
    ]);

    expect(events.map((event) => event.type)).toEqual([
      "agent_start",
      "assistant_message",
      "agent_end",
      "agent_start",
      "assistant_message",
      "agent_end",
      "agent_settled",
    ]);
  });

  it("does not split records at Unicode line separators inside strings", () => {
    const events = parse([Buffer.from(jsonl(assistantEnd("one two three")))]);

    expect(events).toMatchObject([{ type: "assistant_message", text: "one two three" }]);
  });

  it("accepts CRLF line endings", () => {
    const events = parse([Buffer.from(stream.replaceAll("\n", "\r\n"))]);

    expect(events).toEqual(expectedEvents);
  });

  it("flushes a final record that has no trailing newline when the stream ends", () => {
    const events = parse([Buffer.from(JSON.stringify(settled(true)))]);

    expect(events).toEqual([{ type: "agent_settled", aborted: true }]);
  });

  it("reports tool failures and model errors", () => {
    const events = parse([
      Buffer.from(
        jsonl({ ...toolEnd, isError: true }, assistantEnd("", { stopReason: "error", errorMessage: "529 overloaded" })),
      ),
    ]);

    expect(events).toMatchObject([
      { type: "tool_end", id: "call_1", isError: true },
      { type: "assistant_message", text: "", stopReason: "error", errorMessage: "529 overloaded" },
    ]);
  });

  it("reports unparseable lines as malformed and keeps parsing", () => {
    const events = parse([Buffer.from(`not json\n\n42\n{"no":"type"}\n${jsonl(settled())}{"type":"agent_se`)]);

    expect(events).toEqual([
      { type: "malformed", line: "not json" },
      { type: "malformed", line: "42" },
      { type: "malformed", line: '{"no":"type"}' },
      { type: "agent_settled", aborted: false },
      { type: "malformed", line: '{"type":"agent_se' },
    ]);
  });

  it("reports every turn_start once, in stream order, including a leading one", () => {
    const turn = { type: "turn_start" };
    const events = parse([
      Buffer.from(jsonl(turn, { type: "agent_start" }, turn, toolStart, assistantEnd("done"), turn, agentEnd())),
    ]);

    expect(events.map((event) => event.type)).toEqual([
      "turn_start",
      "agent_start",
      "turn_start",
      "tool_start",
      "assistant_message",
      "turn_start",
      "agent_end",
    ]);
  });

  it("reports a standalone turn_start", () => {
    expect(parse([Buffer.from(jsonl({ type: "turn_start" }))])).toEqual([{ type: "turn_start" }]);
  });

  it("reports a turn_start once however the stream is split", () => {
    const bytes = Buffer.from(jsonl({ type: "turn_start" }, { type: "agent_start" }, { type: "turn_start" }));
    const expected = [{ type: "turn_start" }, { type: "agent_start" }, { type: "turn_start" }];

    for (let split = 1; split < bytes.length; split++) {
      expect(parse([bytes.subarray(0, split), bytes.subarray(split)]), `split at byte ${split}`).toEqual(expected);
    }
  });

  it("ignores event types it has no use for", () => {
    const events = parse([Buffer.from(jsonl({ type: "queue_update", steering: [], followUp: [] }))]);

    expect(events).toEqual([]);
  });
});
