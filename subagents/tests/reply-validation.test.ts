import { describe, expect, it } from "vitest";
import { parse, updatesReporting } from "./support/parse-events.js";
import { agentEnd, assistantEnd, jsonl, settled, toolResult, turnEnd } from "./support/pi-events.js";
import { runToEnd } from "./support/run-agent.js";

const malformedEvent = (record: unknown) => ({ type: "malformed", line: JSON.stringify(record) });
const expectMalformed = (...records: unknown[]) => expect(parse(...records)).toEqual(records.map(malformedEvent));
const runWithFinalAnswer = (...records: unknown[]) =>
  runToEnd([{ stdout: jsonl(...records, assistantEnd("Final"), agentEnd(), settled()) }]);
const expectFailedAsMalformed = (result: Awaited<ReturnType<typeof runToEnd>>) => {
  expect(result.status).toBe("failed");
  expect(result.output).toBeUndefined();
  expect(result.error).toMatch(/malformed/i);
};

const update = updatesReporting({ input: 39, output: 7, cost: { total: 0.07 } });

const toolCall = { type: "toolCall", id: "call_1", name: "bash", arguments: { command: "ls" } };
const text = { type: "text", text: "ok" };
const image = { type: "image", data: "", mimeType: "image/png" };
const malformedReply = { role: "assistant", content: [null], usage: { input: 1, output: -1 } };
const notAssistant = [
  ["a user role", { role: "user", content: [], usage: {} }],
  ["no role", { content: [], usage: {} }],
] as const;

describe("usage fields", () => {
  const negative = [
    ["reasoning tokens", { reasoning: -1 }],
    ["one-hour cache writes", { cacheWrite1h: -1 }],
    ["image output tokens", { imageOutput: -1 }],
    ["an input cost", { cost: { input: -1 } }],
    ["an output cost", { cost: { output: -0.01 } }],
    ["a cache read cost", { cost: { cacheRead: -1 } }],
    ["a cache write cost", { cost: { cacheWrite: -1 } }],
  ] as const;

  it.each(negative)(
    "rejects negative %s in a final message, a streaming update and an assistant start",
    (_name, usage) => {
      const records = [
        assistantEnd("x", { usage }),
        update({ type: "thinking_delta", contentIndex: 0, delta: "a" }, usage),
        { type: "message_start", message: { role: "assistant", content: [], usage } },
      ];

      for (const record of records) expectMalformed(record);
    },
  );

  it("accepts the optional fields when they are valid", () => {
    const usage = { input: 1, reasoning: 1, cacheWrite1h: 0, cost: { input: 0.1, total: 0.1 } };

    expect(parse(assistantEnd("x", { usage }))).toMatchObject([{ type: "assistant_message" }]);
  });
});

describe("completion fields", () => {
  it.each([
    ["a numeric stop reason", { stopReason: 42 }],
    ["a null stop reason", { stopReason: null }],
    ["an object error message", { errorMessage: {} }],
  ])("rejects a final message with %s, even when a valid answer follows", async (_name, overrides) => {
    const record = assistantEnd("x", overrides);
    expectMalformed(record);

    expectFailedAsMalformed(await runWithFinalAnswer(record));
  });
});

describe("assistant start and tool end records", () => {
  it("rejects an assistant start with a malformed stop reason, and keeps its usage out of the run", async () => {
    const start = {
      type: "message_start",
      message: { role: "assistant", content: [], stopReason: 42, usage: { input: 77 } },
    };
    expectMalformed(start);

    const result = await runWithFinalAnswer(start);

    expectFailedAsMalformed(result);
    expect(result.usage.input).not.toBe(77);
  });

  it.each(["true", 1, null])(
    "rejects a tool end whose isError is %j, even when a valid answer follows",
    async (isError) => {
      const end = { type: "tool_execution_end", toolCallId: "call_1", toolName: "bash", isError };
      expectMalformed(end);

      expectFailedAsMalformed(await runWithFinalAnswer(end));
    },
  );
});

describe("nested updates", () => {
  it.each([
    ["an empty update", {}],
    ["an update without a type", { contentIndex: 0 }],
    ["a numeric type", { type: 7 }],
    ["a tool call end without its call", { type: "toolcall_end", contentIndex: 0, toolCall: null }],
    [
      "a tool call end holding a text block",
      { type: "toolcall_end", contentIndex: 0, toolCall: { type: "text", text: "x" } },
    ],
    ["a tool call start without its name", { type: "toolcall_start", contentIndex: 0, id: "call_1" }],
    ["a thinking end without its content", { type: "thinking_end", contentIndex: 0 }],
    ["a text start without an index", { type: "text_start" }],
    ["a done update without its message", { type: "done", reason: "stop" }],
    ["a done update holding a malformed assistant message", { type: "done", reason: "stop", message: malformedReply }],
    [
      "an error update holding a malformed assistant message",
      { type: "error", reason: "error", error: malformedReply },
    ],
    ...notAssistant.flatMap(([role, message]): [string, unknown][] => [
      [`a done update holding a message with ${role}`, { type: "done", reason: "stop", message }],
      [`an error update holding a message with ${role}`, { type: "error", reason: "error", error: message }],
    ]),
  ])("reports %s as malformed", (_name, nested) => {
    expectMalformed(update(nested));
  });

  it.each(notAssistant)(
    "fails a run whose error update holds a message with %s despite a final answer",
    async (_name, error) => {
      const nested = { type: "error", reason: "error", error };
      expectFailedAsMalformed(
        await runWithFinalAnswer(update({ type: "text_delta", contentIndex: 0, delta: "Half" }), update(nested)),
      );
    },
  );

  it.each([
    { type: "start" },
    { type: "text_start", contentIndex: 0 },
    { type: "thinking_end", contentIndex: 0, content: "done" },
    { type: "toolcall_start", contentIndex: 1, id: "call_1", toolName: "bash" },
    { type: "toolcall_delta", contentIndex: 1, delta: '{"comm' },
    { type: "toolcall_end", contentIndex: 1, toolCall },
    { type: "done", reason: "stop", message: assistantEnd("x").message },
    { type: "error", reason: "error", error: assistantEnd("", { stopReason: "error" }).message },
  ])("reports a well-formed %j update with its usage", (nested) => {
    expect(parse(update(nested))).toEqual([expect.objectContaining({ type: "assistant_update" })]);
  });

  it("ignores an update of an unknown type without taking its usage", () => {
    expect(parse(update({ type: "hologram" }))).toEqual([]);
  });

  it.each([
    ["an empty update", {}],
    [
      "an error update holding a malformed assistant message",
      { type: "error", reason: "error", error: malformedReply },
    ],
    [
      "a well-formed error update reporting no usage",
      { type: "error", reason: "error", error: assistantEnd("", { stopReason: "error" }).message },
    ],
  ])("keeps the usage streamed before %s instead of replacing it", async (_name, malformed) => {
    const result = await runToEnd([
      {
        stdout: jsonl(
          update({ type: "text_delta", contentIndex: 0, delta: "Half" }),
          update(malformed, { input: 0, output: 0 }),
          assistantEnd("", { stopReason: "error", errorMessage: "boom", usage: {} }),
          agentEnd(),
          settled(),
        ),
      },
    ]);

    expect(result).toMatchObject({
      status: "failed",
      partialOutput: "Half",
      usage: { input: 39, output: 7, cost: 0.07 },
    });
  });

  it("does not take usage from an empty update that is followed by a final answer", async () => {
    const result = await runWithFinalAnswer(update({}, { input: 77 }));

    expect(result).toMatchObject({ status: "failed", usage: { input: 10 } });
    expect(result.output).toBeUndefined();
  });
});

describe("known message roles", () => {
  const messageTypes = ["message_start", "message_end"];

  it.each(["user", "system", "custom"])("rejects a %s message with null content", (role) => {
    for (const type of messageTypes) expectMalformed({ type, message: { role, content: null } });
  });

  it.each(
    messageTypes.flatMap((type): [string, string, unknown][] => [
      [type, "an image", [image]],
      [type, "text and an image", [text, image]],
      [type, "a thinking block", [{ type: "thinking", thinking: "considering" }]],
    ]),
  )("rejects a system %s holding %s, even when a valid answer follows", async (type, _name, content) => {
    const record = { type, message: { role: "system", content } };
    expectMalformed(record);

    expectFailedAsMalformed(await runWithFinalAnswer(record));
  });

  it.each([
    ["empty text", ""],
    ["a string", "Be brief"],
    ["text blocks", [text, text]],
  ])("ignores a system message holding %s", (_name, content) => {
    expect(parse(...messageTypes.map((type) => ({ type, message: { role: "system", content } })))).toEqual([]);
  });

  it("ignores an unknown role named like an object property", () => {
    expect(parse({ type: "message_end", message: { role: "constructor", content: null } })).toEqual([]);
  });
});

describe("turn and run summaries", () => {
  const { message: reply } = assistantEnd("Final");
  const withoutUsage = { ...reply, usage: undefined };
  const expectFailureAfterAnswer = async (record: unknown) =>
    expectFailedAsMalformed(await runToEnd([{ stdout: jsonl(assistantEnd("Final"), record, agentEnd(), settled()) }]));

  it.each<[string, unknown]>([
    ["no message", undefined],
    ["a null message", null],
    ["text as its message", "Final"],
    ["a message without a role", { ...reply, role: undefined }],
    ["a user message", { ...reply, role: "user" }],
    ["a message with a null content block", { ...reply, content: [null] }],
    ["a message without usage", withoutUsage],
    ["a message with a numeric stop reason", { ...reply, stopReason: 42 }],
  ])("rejects a turn summary with %s, with and without tool results, after a valid answer", async (_name, message) => {
    const summary = turnEnd(message, toolResult());
    expectMalformed(turnEnd(message), summary);

    await expectFailureAfterAnswer(summary);
  });

  const invalidMessages: [string, unknown][] = [
    ["a null message", null],
    ["text as a message", "Final"],
    ["a message without a role", { ...reply, role: undefined }],
    ["a message with an empty role", { ...reply, role: "" }],
    ["a reply with a null content block", { ...reply, content: [null] }],
    ["a reply without usage", withoutUsage],
    ["a user message with null content", { role: "user", content: null }],
    ["a custom message with null content", { role: "custom", content: null }],
    ["a system message with an image", { role: "system", content: [image] }],
    ["a tool result without a call id", toolResult({ toolCallId: undefined })],
  ];

  it.each<[string, unknown]>([
    ["no messages", undefined],
    ["null messages", null],
    ["a record as its messages", { 0: reply }],
    ...invalidMessages.map(([name, message]): [string, unknown] => [name, [message, reply]]),
  ])("rejects a run summary with %s after a valid answer", async (_name, messages) => {
    const summary = { ...agentEnd(), messages };
    expectMalformed(summary);

    await expectFailureAfterAnswer(summary);
  });
});

describe("tool results", () => {
  const reports = [
    ["message_start", (result: unknown) => ({ type: "message_start", message: result })],
    ["message_end", (result: unknown) => ({ type: "message_end", message: result })],
    ["turn_end", (result: unknown) => turnEnd(assistantEnd("x").message, toolResult(), result)],
  ] as const;

  it.each([
    ["no call id", { toolCallId: undefined }],
    ["a numeric call id", { toolCallId: 1 }],
    ["no tool name", { toolName: undefined }],
    ["a numeric tool name", { toolName: 7 }],
    ["no isError", { isError: undefined }],
    ["a string isError", { isError: "false" }],
    ["no timestamp", { timestamp: undefined }],
    ["a string timestamp", { timestamp: "1" }],
    ["no content", { content: undefined }],
    ["null content", { content: null }],
    ["a bare string as content", { content: "text" }],
    ["an unknown content block", { content: [{ type: "hologram" }] }],
    ["negative usage", { usage: { input: -1 } }],
  ])("rejects a result with %s in a message start, a message end and a turn summary", (_name, overrides) => {
    expectMalformed(...reports.map(([, report]) => report(toolResult(overrides))));
  });

  it.each(reports)(
    "fails a run whose %s holds a result without a call id despite a final answer",
    async (_name, report) => {
      expectFailedAsMalformed(await runWithFinalAnswer(report(toolResult({ toolCallId: undefined }))));
    },
  );

  it("fails a run that holds a tool result with null content after the answer", async () => {
    const malformed = { type: "message_end", message: toolResult({ content: null }) };
    expectFailedAsMalformed(
      await runToEnd([{ stdout: jsonl(assistantEnd("Earlier"), malformed, agentEnd(), settled()) }]),
    );
  });

  it.each(reports)("reports tool activity for a %s with a valid result or a mixed-content error", (_name, report) => {
    const events = parse(
      report(toolResult()),
      report(toolResult({ content: [text, image], isError: true, usage: { input: 1 } })),
    );

    expect(events).toMatchObject([{ type: "tool_result" }, { type: "tool_result" }]);
  });
});

describe("turn_start", () => {
  const turn = { type: "turn_start" };

  it("is reported as the first event, after agent_start and after agent_end", () => {
    expect(parse(turn, { type: "agent_start" }, turn, agentEnd(), turn)).toEqual([
      { type: "turn_start" },
      { type: "agent_start" },
      { type: "turn_start" },
      { type: "agent_end", willRetry: false },
      { type: "turn_start" },
    ]);
  });

  it("stops an earlier reply from succeeding when another turn starts and produces none", async () => {
    const result = await runToEnd([
      { stdout: jsonl({ type: "agent_start" }, turn, assistantEnd("Old"), turn, agentEnd(), settled()) },
    ]);

    expect(result).toMatchObject({ status: "failed", partialOutput: "Old" });
    expect(result.output).toBeUndefined();
  });

  it("completes when the later turn replies", async () => {
    const result = await runToEnd([
      {
        stdout: jsonl(
          { type: "agent_start" },
          turn,
          assistantEnd("Old"),
          turn,
          assistantEnd("New"),
          agentEnd(),
          settled(),
        ),
      },
    ]);

    expect(result).toMatchObject({ status: "completed", output: "New" });
  });

  it("stops an earlier settled reply from succeeding when a new turn starts and never settles", async () => {
    const result = await runToEnd([
      { stdout: jsonl(assistantEnd("Old"), agentEnd(), settled(), { type: "turn_start" }) },
    ]);

    expect(result.status).toBe("failed");
    expect(result.output).toBeUndefined();
    expect(result.partialOutput).toBeUndefined();
  });
});

describe("an assistant message that starts populated", () => {
  const started = {
    type: "message_start",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "Partial" }],
      usage: { input: 10, output: 5, cost: { total: 0.02 } },
    },
  };

  it("reports the text and usage the message already holds", () => {
    expect(parse(started)).toEqual([
      {
        type: "assistant_start",
        text: ["Partial"],
        usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: 0.02 },
      },
    ]);
  });

  it("keeps both when pi exits with an error before the message ends", async () => {
    const result = await runToEnd([{ stdout: jsonl(started) }, { exit: 1 }]);

    expect(result).toMatchObject({ status: "failed", partialOutput: "Partial", usage: { input: 10, output: 5 } });
  });

  it("does not count the usage twice when the final message follows", async () => {
    const result = await runToEnd([{ stdout: jsonl(started, assistantEnd("Partial"), agentEnd(), settled()) }]);

    expect(result).toMatchObject({ status: "completed", usage: { input: 10, output: 5 } });
  });
});

describe("partial output after tool activity", () => {
  const requesting = assistantEnd("Checking", {
    stopReason: "toolUse",
    content: [{ type: "text", text: "Checking" }, toolCall],
  });
  const toolEnd = { type: "tool_execution_end", toolCallId: "call_1", toolName: "bash", isError: false };

  it.each([
    ["an empty reply", assistantEnd("")],
    ["an empty model error", assistantEnd("", { stopReason: "error", errorMessage: "529 overloaded" })],
  ])("keeps the text written before the tool call when %s follows it", async (_name, reply) => {
    const result = await runToEnd([{ stdout: jsonl(requesting, toolEnd, reply, agentEnd(), settled()) }]);

    expect(result).toMatchObject({ status: "failed", partialOutput: "Checking" });
    expect(result.output).toBeUndefined();
  });

  it("still reports the reply as incomplete when an empty reply follows tool activity", async () => {
    const result = await runToEnd([{ stdout: jsonl(requesting, toolEnd, assistantEnd(""), agentEnd(), settled()) }]);

    expect(result.error).toMatch(/incomplete/i);
  });

  it("completes when a full reply follows the tool activity", async () => {
    const result = await runToEnd([
      { stdout: jsonl(requesting, toolEnd, assistantEnd(""), assistantEnd("Done"), agentEnd(), settled()) },
    ]);

    expect(result).toMatchObject({ status: "completed", output: "Done" });
  });
});
