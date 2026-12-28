import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runAgent, type RunOptions } from "../src/runner.js";
import { reportedProgress, toolEnd, toolStart } from "./support/activity.js";
import { expectInputPipesReleased, expectPipeFailure, startBreakablePipe } from "./support/instruction-pipes.js";
import { malformedMessageRecords } from "./support/malformed-records.js";
import { suiteTimeout } from "./support/ownership.js";
import { agentEnd, assistantEnd, jsonl, settled, toolResult } from "./support/pi-events.js";
import { expectGone } from "./support/processes.js";
import { agent, cancelOnceReady, runOptions, runToEnd, startUntilReady, type StandIn } from "./support/run-agent.js";
import { standInPi, type Step } from "./support/stand-in-pi.js";
import { makeTempDir, writeFileIn } from "./support/temp-dir.js";

vi.mock("node:child_process", { spy: true });

const textDelta = (delta: string, input: number, output: number, contentIndex = 0) => ({
  type: "message_update",
  usage: { input, output, cacheRead: 0, cacheWrite: 0, totalTokens: input + output, cost: { total: 0.5 } },
  assistantMessageEvent: { type: "text_delta", contentIndex, delta },
});

describe("runAgent final reply", () => {
  it.each(["length", "toolUse"])("fails when the last message stopped with %s", async (stopReason) => {
    const result = await runToEnd([{ stdout: jsonl(assistantEnd('{"test":', { stopReason }), agentEnd(), settled()) }]);

    expect(result).toMatchObject({ status: "failed", partialOutput: '{"test":' });
    expect(result.output).toBeUndefined();
    expect(result.error).toContain(stopReason);
  });

  it("fails when an assistant message arrives after the last settlement", async () => {
    const result = await runToEnd([
      { stdout: jsonl(assistantEnd("First"), agentEnd(), settled(), assistantEnd("Second")) },
    ]);

    expect(result).toMatchObject({ status: "failed", partialOutput: "Second" });
    expect(result.error).toMatch(/incomplete/i);
  });

  it("fails when pi settles after announcing a retry that never produced a reply", async () => {
    const result = await runToEnd([{ stdout: jsonl(assistantEnd("Draft"), agentEnd(true), settled()) }]);

    expect(result).toMatchObject({ status: "failed", partialOutput: "Draft" });
    expect(result.error).toMatch(/retry/i);
  });
});

describe("runAgent attempt boundaries", () => {
  const starts = [
    ["agent_start", { type: "agent_start" }],
    ["an assistant message_start", { type: "message_start", message: { role: "assistant", content: [] } }],
    ["a tool result", { type: "message_end", message: toolResult() }],
  ] as const;

  it.each(starts)("a settled reply cannot succeed once %s begins another attempt", async (_name, start) => {
    const result = await runToEnd([{ stdout: jsonl(assistantEnd("Old answer"), agentEnd(), settled(), start) }]);

    expect(result.status).toBe("failed");
    expect(result.output).toBeUndefined();
    expect(result.partialOutput).toBeUndefined();
  });

  it.each(starts)("an interrupted retry keeps no text of the attempt it replaced after %s", async (_name, start) => {
    const retried = assistantEnd("Earlier", { stopReason: "error", errorMessage: "529 overloaded" });
    const result = await runToEnd([{ stdout: jsonl(retried, agentEnd(true), start) }]);

    expect(result.status).toBe("failed");
    expect(result.partialOutput).toBeUndefined();
  });

  it("fails when a reply is still streaming after an earlier one completed in the same attempt", async () => {
    const result = await runToEnd([
      { stdout: jsonl(assistantEnd("Old", { stopReason: "toolUse" }), textDelta("New", 1, 1), agentEnd(), settled()) },
    ]);

    expect(result).toMatchObject({ status: "failed", partialOutput: "New" });
    expect(result.output).toBeUndefined();
    expect(result.error).toMatch(/incomplete/i);
  });

  it("fails when pi settles a run that never ended", async () => {
    const result = await runToEnd([{ stdout: jsonl(assistantEnd("Answer"), settled()) }]);

    expect(result.status).toBe("failed");
    expect(result.output).toBeUndefined();
  });

  it.each(malformedMessageRecords)("fails instead of keeping an earlier answer after %s", async (_name, record) => {
    const result = await runToEnd([{ stdout: jsonl(assistantEnd("Earlier"), record, agentEnd(), settled()) }]);

    expect(result.status).toBe("failed");
    expect(result.output).toBeUndefined();
    expect(result.error).toMatch(/malformed/i);
  });
});

describe("runAgent tool calls", () => {
  const toolStart = { type: "tool_execution_start", toolCallId: "call_1", toolName: "bash", args: {} };
  const toolEnd = { type: "tool_execution_end", toolCallId: "call_1", toolName: "bash", isError: false };

  it("a settled reply cannot succeed once a tool call starts again", async () => {
    const result = await runToEnd([{ stdout: jsonl(assistantEnd("Old answer"), agentEnd(), settled(), toolStart) }]);

    expect(result.status).toBe("failed");
    expect(result.output).toBeUndefined();
    expect(result.partialOutput).toBeUndefined();
  });

  it("fails when a tool call is still unfinished at settlement", async () => {
    const result = await runToEnd([
      { stdout: jsonl(assistantEnd("Let me check", { stopReason: "stop" }), toolStart, agentEnd(), settled()) },
    ]);

    expect(result).toMatchObject({ status: "failed", partialOutput: "Let me check" });
    expect(result.output).toBeUndefined();
    expect(result.error).toMatch(/tool call/i);
  });

  it("completes once every tool call has finished", async () => {
    const result = await runToEnd([
      {
        stdout: jsonl(
          assistantEnd("Checking", { stopReason: "toolUse" }),
          toolStart,
          toolEnd,
          assistantEnd("Done"),
          agentEnd(),
          settled(),
        ),
      },
    ]);

    expect(result).toMatchObject({ status: "completed", output: "Done" });
  });

  const [first, second, third] = ["First", "Second", "Third"].map((text) => assistantEnd(text));
  const runWithSummary = (delivered: (typeof first)[], ...listed: (typeof first | undefined)[]) => {
    const messages = listed.map((reply) => reply?.message ?? toolResult());
    return runToEnd([{ stdout: jsonl(...delivered, agentEnd(false, messages), settled()) }]);
  };

  it("fails when the run summary lists the latest delivered reply before a tool result, not all earlier ones", async () => {
    const result = await runWithSummary([first, second], second, undefined, third);

    expect(result).toMatchObject({ status: "failed", partialOutput: "Second" });
    expect(result.error).toMatch(/incomplete/i);
  });

  it("fails without partial output when only the run summary holds a reply after a tool result", async () => {
    const result = await runWithSummary([], undefined, first);

    expect(result.status).toBe("failed");
    expect(result.error).toMatch(/incomplete/i);
    expect(result.partialOutput).toBeUndefined();
  });

  it("completes when equal replies were delivered before and after a tool result that only the summary has", async () => {
    const result = await runWithSummary([first, first], first, undefined, first);

    expect(result).toMatchObject({ status: "completed", output: "First" });
  });
});

describe("runAgent in-progress reply", () => {
  const streamed: Step[] = [
    {
      stdout: jsonl(
        assistantEnd("Earlier", { stopReason: "toolUse" }),
        textDelta("Hel", 100, 1),
        textDelta("lo", 100, 2),
      ),
    },
  ];

  it("keeps streamed text and cumulative usage when cancelled", async () => {
    const result = await cancelOnceReady(await standInPi([...streamed, { ready: true }, { hang: true }]));

    expect(result).toMatchObject({
      status: "cancelled",
      partialOutput: "Hello",
      usage: { input: 110, output: 7, turns: 1 },
    });
  });

  it("keeps streamed text and usage when the child fails", async () => {
    const result = await runToEnd([...streamed, { exit: 1 }]);

    expect(result).toMatchObject({ status: "failed", partialOutput: "Hello", usage: { input: 110, output: 7 } });
  });

  it.each([20_000_000, 4_294_967_294, 4_294_967_295])(
    "keeps streamed text at content index %i without allocating for it",
    async (index) => {
      const started = performance.now();
      const result = await runToEnd([{ stdout: jsonl(textDelta("Hi", 1, 1, index)) }, { exit: 1 }]);

      expect(result).toMatchObject({ status: "failed", partialOutput: "Hi" });
      expect(performance.now() - started).toBeLessThan(2000);
    },
  );

  it("keeps streamed blocks in content order", async () => {
    const result = await runToEnd([
      { stdout: jsonl(textDelta("world", 1, 1, 5), textDelta("Hello ", 1, 2, 2)) },
      { exit: 1 },
    ]);

    expect(result.partialOutput).toBe("Hello world");
  });

  it("drops the streamed text once the message completes", async () => {
    const result = await runToEnd([
      { stdout: jsonl(textDelta("Hel", 100, 1), assistantEnd("Hello"), agentEnd(), settled()) },
    ]);

    expect(result).toMatchObject({ status: "completed", output: "Hello", usage: { input: 10, output: 5, turns: 1 } });
  });

  it("counts the usage of an attempt abandoned mid-stream once", async () => {
    const result = await runToEnd([
      {
        stdout: jsonl(
          textDelta("Dra", 100, 1),
          textDelta("ft", 100, 3),
          agentEnd(true),
          assistantEnd("Recovered"),
          agentEnd(),
          settled(),
        ),
      },
    ]);

    expect(result).toMatchObject({
      status: "completed",
      output: "Recovered",
      usage: { input: 110, output: 8, turns: 1 },
    });
  });
});

describe("runAgent last record without a line end", () => {
  const reply = assistantEnd("Notes", { thinkingLevel: "minimal" });
  const complete = jsonl({ type: "agent_start" }, reply).trimEnd();

  async function run(steps: Step[], signal?: AbortSignal) {
    const standIn = await standInPi(steps);
    const levels: unknown[] = [];
    const onProgress: RunOptions["onProgress"] = (progress) => levels.push(progress.reportedThinkingLevel);
    const running = runAgent(runOptions(standIn, { onProgress, ...(signal && { signal }) }));
    return { standIn, levels, running };
  }

  it("reports the thinking level it names, without passing off the interrupted stream as a success", async () => {
    const { levels, running } = await run([{ stdout: complete }]);

    const result = await running;

    expect(result).toMatchObject({ status: "failed", partialOutput: "Notes", usage: { input: 10, turns: 1 } });
    expect(result.output).toBeUndefined();
    expect(result.error).toMatch(/incomplete/i);
    expect(levels.at(-1)).toBe("minimal");
  });

  it("reports the thinking level it names when the run is cancelled", async () => {
    const cancel = new AbortController();
    const { standIn, levels, running } = await run(
      [{ stdout: complete }, { ready: true }, { hang: true }],
      cancel.signal,
    );
    await vi.waitFor(() => expect(existsSync(standIn.readyFile)).toBe(true), { timeout: 10_000 });
    cancel.abort();

    expect(await running).toMatchObject({ status: "cancelled", partialOutput: "Notes" });
    expect(levels.at(-1)).toBe("minimal");
  });

  it("ends the time of the tool call that it finishes", async () => {
    const call = { toolCallId: "call_1", toolName: "bash" };
    const start = { type: "tool_execution_start", ...call, args: {} };
    const end = { type: "tool_execution_end", ...call, isError: false };
    const onProgress = vi.fn<NonNullable<RunOptions["onProgress"]>>();

    await runAgent(runOptions(await standInPi([{ stdout: jsonl(start, end).trimEnd() }]), { onProgress }));

    expect(onProgress.mock.lastCall![0].tools).toEqual([
      { name: "bash", state: "done", startedAt: expect.any(Number), endedAt: expect.any(Number) },
    ]);
  });

  describe("after the last of 51 calls has finished first", () => {
    const starts = Array.from({ length: 51 }, (_, index) => toolStart(`call_${index}`, "read"));
    const records = [...starts, toolEnd("call_50", "read")];
    const onlyFinished = { toolCount: 51, tools: [{ number: 51, state: "done" }] };

    it("reports the calls that finished, and none as running, once the run is over", async () => {
      expect(await reportedProgress(...records)).toMatchObject(onlyFinished);
    });

    it("reports all calls while the others run, and only the finished one once the run is cancelled", async () => {
      const onProgress = vi.fn<NonNullable<RunOptions["onProgress"]>>();
      const standIn = await standInPi([{ stdout: jsonl(...records) }, { ready: true }, { hang: true }]);
      const { running, abort } = await startUntilReady(standIn, { onProgress });
      await vi.waitFor(() => expect(onProgress.mock.lastCall?.[0].tools.at(-1)?.state).toBe("done"));
      expect(onProgress.mock.lastCall![0].tools).toHaveLength(51);

      abort();

      expect(await running).toMatchObject({ status: "cancelled" });
      expect(onProgress.mock.lastCall![0]).toMatchObject(onlyFinished);
    });
  });

  it("reports no thinking level from a record that was cut, and fails", async () => {
    const { levels, running } = await run([{ stdout: complete.slice(0, -5) }]);

    expect(await running).toMatchObject({ status: "failed", error: expect.stringMatching(/malformed/) });
    expect(levels.at(-1)).toBeUndefined();
  });
});

describe("runAgent instruction handoff failures", () => {
  const startupError = "Receiver startup failed";
  const promptError = "The task prompt was rejected";
  const pipe = new URL("../src/instruction-pipe.ts", import.meta.url).href;
  const fixture = new URL("./fixtures/instruction-prompt.mjs", import.meta.url).href;

  it.each([
    [
      "a receiver startup error before acknowledgment",
      startupError,
      `import { readPipeRecord } from ${JSON.stringify(pipe)};
await readPipeRecord(process.stdin);
process.stdout.write(${JSON.stringify(jsonl({ type: "extension_error", event: "session_start", error: startupError }))});`,
    ],
    [
      "a matching prompt rejection after unrelated handled responses",
      promptError,
      `import { receiveInstructionPrompt } from ${JSON.stringify(fixture)};
const { id } = await receiveInstructionPrompt({ keepInputOpen: true });
const handled = { type: "response", success: true, data: { disposition: "handled" } };
const send = (record) => process.stdout.write(JSON.stringify(record) + "\\n");
send({ ...handled, id: "other-prompt", command: "prompt" });
send({ ...handled, id, command: "follow_up" });
send({ type: "response", id, command: "prompt", success: false, error: ${JSON.stringify(promptError)} });`,
    ],
  ])("reports %s and lets the child exit on EOF", suiteTimeout, async (_scenario, error, simulateFailure) => {
    const dir = await makeTempDir();
    const script = await writeFileIn(
      dir,
      "handoff-failure.mjs",
      `import { writeFileSync } from "node:fs";
${simulateFailure}
for await (const chunk of process.stdin) throw new Error("Unexpected input: " + chunk);
writeFileSync("input-closed", "");`,
    );
    const pi = { command: process.execPath, args: [script] };

    const result = await runAgent(runOptions({ dir, pi }, { signal: AbortSignal.timeout(10_000) }));

    expect(result).toMatchObject({
      status: "failed",
      error: expect.stringContaining(error),
      usage: { input: 0, output: 0, turns: 0 },
    });
    expect(result.output).toBeUndefined();
    expect(result.partialOutput).toBeUndefined();
    expect(existsSync(join(dir, "input-closed"))).toBe(true);
  });
});

// The Windows launcher keeps its own input handle, so a child that closes its copy does not break the pipe there.
describe.skipIf(process.platform === "win32")("runAgent broken instruction pipe", suiteTimeout, () => {
  it.each(["instructions", "task prompt"] as const)(
    "promptly stops a live child that closes its input during the %s write and reports the pipe failure",
    async (write) => {
      const { standIn, delivery, breakPipe } = await startBreakablePipe(write);

      const { result, pipeError, elapsedMs } = await breakPipe();

      expect(elapsedMs).toBeLessThan(4_000);
      expectPipeFailure(result, pipeError);
      expect(result.error).not.toMatch(/may still be running/i);
      expectInputPipesReleased(delivery);
      await expectGone((await standIn.readInvocation()).pid);
    },
  );
});

describe("runAgent launch failures", () => {
  afterEach(() => vi.unstubAllEnvs());

  const run = (standIn: StandIn, task: string, pi?: { command: string; args: string[] }, instructions = "") =>
    runAgent({
      agent: { ...agent, instructions },
      task,
      resolved: { model: undefined, thinkingLevel: undefined, tools: [] },
      cwd: standIn.dir,
      pi: pi ?? standIn.pi,
    });

  const launch = async (task: string, pi?: { command: string; args: string[] }) => run(await standInPi([]), task, pi);

  it("reports a task the operating system rejects as a failed result", async () => {
    const result = await launch("contains a null \0 character");

    expect(result.status).toBe("failed");
    expect(result.error).toMatch(/Failed to launch pi/);
  });

  it.each(["", agent.instructions])(
    "preserves the failing extension path between verbose startup messages (instructions: %j)",
    suiteTimeout,
    async (instructions) => {
      const standIn = await standInPi([
        { stderr: `${"a".repeat(4500)}\nError: Failed to load ex` },
        { stderr: 'tension "broken-guard.mjs": factory failed\n' },
        { stderr: `${"z".repeat(4500)}\n` },
        { exit: 1 },
      ]);
      const guard = await writeFileIn(standIn.dir, "broken-guard.mjs", "export default () => {};");

      const result = await runAgent(
        runOptions(standIn, { agent: { ...agent, instructions, extensions: [guard] }, agentDir: standIn.dir }),
      );

      expect(result).toMatchObject({
        status: "failed",
        error: expect.stringContaining('Failed to load extension "broken-guard.mjs": factory failed'),
      });
      expect(result.error).not.toContain("a".repeat(20));
    },
  );

  it("delivers private instructions even with an unusable temp directory", async () => {
    const standIn = await standInPi([{ stdout: jsonl(assistantEnd("Done"), agentEnd(), settled()) }]);
    const notADirectory = await writeFileIn(standIn.dir, "not-a-directory", "");
    for (const name of ["TMPDIR", "TMP", "TEMP"]) vi.stubEnv(name, notADirectory);

    const result = await run(standIn, "Review the diff", undefined, agent.instructions);

    expect(result).toMatchObject({ status: "completed", output: "Done" });
  });

  it.skipIf(process.platform === "win32")("reports an oversized task as a failed result", async () => {
    const result = await launch("x".repeat(4 * 1024 * 1024), { command: "/bin/true", args: [] });

    expect(result.status).toBe("failed");
    expect(result.error).toMatch(/Failed to launch pi/);
  });
});
