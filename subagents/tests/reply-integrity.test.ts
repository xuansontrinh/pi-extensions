import { describe, expect, it } from "vitest";
import { createExecutionState } from "../src/execution-state.js";
import { parse, updatesReporting } from "./support/parse-events.js";
import { agentEnd, assistantEnd, jsonl, settled, toolResult, turnEnd } from "./support/pi-events.js";
import { runToEnd } from "./support/run-agent.js";

const toolCall = { type: "toolCall", id: "call_1", name: "bash", arguments: { command: "ls" } };
const requestingTool = (stopReason: string) =>
  assistantEnd("Let me look", { stopReason, content: [{ type: "text", text: "Let me look" }, toolCall] });

const toolStart = { type: "tool_execution_start", toolCallId: "call_1", toolName: "bash", args: {} };
const toolUpdate = { ...toolStart, type: "tool_execution_update", partialResult: { content: [] } };
const toolEnd = { type: "tool_execution_end", toolCallId: "call_1", toolName: "bash", isError: false };

const resultStart = { type: "message_start", message: toolResult() };
const resultEnd = { type: "message_end", message: toolResult() };
const resultOnly: [string, object[]][] = [
  ["has only its result message", [resultEnd]],
  ["has only the start of its result message", [resultStart]],
  ["has only its result in a turn summary", [turnEnd(assistantEnd("Before").message, toolResult())]],
];

const streamUpdate = updatesReporting({ input: 100, output: 1 });

const thinkingDelta = { type: "thinking_delta", contentIndex: 0, delta: "considering" };

const oneTurn = { input: 10, output: 5, turns: 1 };

describe("runAgent replies around tool calls", () => {
  it.each(["stop", "toolUse"])(
    "a message that requests a tool call is not a final answer, whatever its stop reason (%s)",
    async (stopReason) => {
      const result = await runToEnd([{ stdout: jsonl(requestingTool(stopReason), agentEnd(), settled()) }]);

      expect(result).toMatchObject({ status: "failed", partialOutput: "Let me look", usage: oneTurn });
      expect(result.output).toBeUndefined();
      expect(result.error).toMatch(/incomplete/i);
    },
  );

  it.each([
    ["starts and finishes", [toolStart, toolEnd]],
    ["starts, reports progress and finishes", [toolStart, toolUpdate, toolEnd]],
    ["reports progress", [toolUpdate]],
    ["finishes", [toolEnd]],
    ...resultOnly,
  ])("a reply cannot succeed when tool activity follows it and a tool call %s", async (_name, activity) => {
    const result = await runToEnd([{ stdout: jsonl(assistantEnd("Before"), ...activity, agentEnd(), settled()) }]);

    expect(result.output).toBeUndefined();
    expect(result).toMatchObject({ status: "failed", partialOutput: "Before", usage: oneTurn });
    expect(result.error).toMatch(/incomplete/i);
  });

  it.each(resultOnly)("completes with the fresh reply that follows a tool call that %s", async (_name, activity) => {
    const result = await runToEnd([
      { stdout: jsonl(assistantEnd("Before"), ...activity, assistantEnd("Done"), agentEnd(), settled()) },
    ]);

    expect(result).toMatchObject({ status: "completed", output: "Done", usage: { input: 20, output: 10, turns: 2 } });
  });

  it("counts a call once when execution events, result messages and a turn summary all describe it", () => {
    const request = requestingTool("toolUse");
    const state = createExecutionState();
    state.apply(
      parse(
        request,
        toolStart,
        toolEnd,
        resultStart,
        resultEnd,
        turnEnd(request.message, toolResult()),
        assistantEnd("Done"),
        agentEnd(),
        settled(),
      ),
    );

    expect(state.result()).toEqual({ output: "Done" });
    expect(state.tools()).toEqual([{ name: "bash", state: "done" }]);
    expect(state.usage()).toMatchObject({ input: 20, output: 10, turns: 2 });
  });

  it("completes with a reply that a turn summary without tool results follows", async () => {
    const reply = assistantEnd("Done");
    const result = await runToEnd([{ stdout: jsonl(reply, turnEnd(reply.message), agentEnd(), settled()) }]);

    expect(result).toMatchObject({ status: "completed", output: "Done", usage: oneTurn });
  });

  it.each(["stop", "toolUse"])(
    "completes with the fresh reply that follows tool activity after a request that stopped with %s",
    async (stopReason) => {
      const result = await runToEnd([
        {
          stdout: jsonl(
            requestingTool(stopReason),
            toolStart,
            toolUpdate,
            toolEnd,
            assistantEnd("Done"),
            agentEnd(),
            settled(),
          ),
        },
      ]);

      expect(result).toMatchObject({ status: "completed", output: "Done", usage: { input: 20, output: 10, turns: 2 } });
    },
  );
});

const malformedRecords = [
  ["a tool start without an id", { ...toolStart, toolCallId: undefined }],
  ["a tool start with a numeric name", { ...toolStart, toolName: 7 }],
  ["a tool update without an id", { ...toolUpdate, toolCallId: undefined }],
  ["a tool end without an id", { ...toolEnd, toolCallId: undefined }],
  ["a tool call block with a numeric id", assistantEnd("x", { content: [{ ...toolCall, id: 1 }] })],
  ["an assistant message with negative token counts", assistantEnd("x", { usage: { input: -1, output: 1 } })],
  ["an assistant message with negative cost", assistantEnd("x", { usage: { input: 1, cost: { total: -0.01 } } })],
  ["a stream update with negative token counts", streamUpdate(thinkingDelta, { input: -1, output: 1 })],
  ["a stream update with negative cost", streamUpdate(thinkingDelta, { input: 1, cost: { total: -1 } })],
  ["a text_end without its content", streamUpdate({ type: "text_end", contentIndex: 0 })],
  ["a text_end with numeric content", streamUpdate({ type: "text_end", contentIndex: 0, content: 7 })],
  ["a text_delta at a fractional index", streamUpdate({ type: "text_delta", contentIndex: 1.5, delta: "a" })],
] as const;

describe("malformed records", () => {
  it.each(malformedRecords)("the parser reports %s as malformed", (_name, record) => {
    expect(parse(record)).toEqual([{ type: "malformed", line: JSON.stringify(record) }]);
  });

  it.each(malformedRecords)("runAgent fails instead of keeping an earlier answer after %s", async (_name, record) => {
    const result = await runToEnd([{ stdout: jsonl(assistantEnd("Earlier"), record, agentEnd(), settled()) }]);

    expect(result.status).toBe("failed");
    expect(result.output).toBeUndefined();
    expect(result.error).toMatch(/malformed/i);
  });
});

describe("well-formed stream updates", () => {
  const update = streamUpdate(thinkingDelta, { input: 100, output: 1, cost: { total: 0.5 } });

  it("the parser accepts a valid update that carries usage", () => {
    expect(parse(update)).toEqual([
      expect.objectContaining({ type: "assistant_update", usage: expect.objectContaining({ input: 100, output: 1 }) }),
    ]);
  });

  it("runAgent completes with the final reply after a valid update", async () => {
    const result = await runToEnd([{ stdout: jsonl(update, assistantEnd("Final"), agentEnd(), settled()) }]);

    expect(result).toMatchObject({ status: "completed", output: "Final", usage: oneTurn });
  });
});

describe("well-formed records outside the reply", () => {
  const note = { role: "custom", customType: "note", content: "Remember this", display: true, timestamp: 1 };
  const irrelevant = [
    { type: "message_start", message: note },
    { type: "message_end", message: note },
    { type: "message_end", message: { ...note, content: [{ type: "image", data: "", mimeType: "image/png" }] } },
    { type: "queue_update", steering: [], followUp: [] },
    { type: "compaction_start", reason: "threshold" },
  ];

  it("the parser ignores them", () => {
    expect(parse(...irrelevant)).toEqual([]);
  });

  it("runAgent still completes with the final reply around them", async () => {
    const result = await runToEnd([
      { stdout: jsonl(...irrelevant, assistantEnd("Final"), ...irrelevant, agentEnd(), settled()) },
    ]);

    expect(result).toMatchObject({ status: "completed", output: "Final", usage: oneTurn });
  });
});
