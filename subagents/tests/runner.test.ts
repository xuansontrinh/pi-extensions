import { existsSync } from "node:fs";
import { readdir, realpath } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ResolvedTask } from "../src/resolve.js";
import { runAgent } from "../src/runner.js";
import type { AgentDefinition } from "../src/types.js";
import { agentEnd, assistantEnd, jsonl, sessionHeader, settled } from "./support/pi-events.js";
import { expectGone, readPid } from "./support/processes.js";
import { standInPi, type Step } from "./support/stand-in-pi.js";
import { makeTempDir } from "./support/temp-dir.js";

const agent: AgentDefinition = {
  name: "reviewer",
  description: "Reviews changes",
  instructions: "Review carefully and report findings.",
  source: "global",
  filePath: "/agents/reviewer.md",
};
const unset: ResolvedTask = { model: undefined, thinkingLevel: undefined, tools: [] };

const completed = (text: string): Step[] => [
  { stdout: jsonl(sessionHeader, assistantEnd(text), agentEnd(), settled()) },
];

type StandIn = Awaited<ReturnType<typeof standInPi>>;

function options(standIn: StandIn, overrides: Partial<Parameters<typeof runAgent>[0]> = {}) {
  return { agent, task: "Review the diff", resolved: unset, cwd: standIn.dir, pi: standIn.pi, ...overrides };
}

async function launchedWith(overrides: Partial<Parameters<typeof runAgent>[0]> = {}) {
  const standIn = await standInPi(completed("done"));
  await runAgent(options(standIn, overrides));
  return standIn.readInvocation();
}

const flagValue = (args: string[], flag: string) => args[args.indexOf(flag) + 1];

async function runAndReport(steps: Step[]) {
  const standIn = await standInPi(steps);
  return runAgent(options(standIn));
}

afterEach(() => vi.unstubAllEnvs());

describe("runAgent launch", () => {
  it("starts a non-persistent json-mode pi with the selected model, thinking level and tools", async () => {
    const { args } = await launchedWith({
      resolved: { model: "anthropic/claude-sonnet-4-5", thinkingLevel: "high", tools: ["read", "grep"] },
    });

    expect(flagValue(args, "--mode")).toBe("json");
    expect(args.includes("-p") || args.includes("--print")).toBe(true);
    expect(args).toContain("--no-session");
    expect(flagValue(args, "--model")).toBe("anthropic/claude-sonnet-4-5");
    expect(flagValue(args, "--thinking")).toBe("high");
    expect(flagValue(args, "--tools")).toBe("read,grep");
    expect(args).not.toContain("--no-tools");
  });

  it("leaves model and thinking to pi's defaults when none is resolved", async () => {
    const { args } = await launchedWith();

    expect(args).not.toContain("--model");
    expect(args).not.toContain("--thinking");
  });

  it("starts the child with no tools when the agent configures none", async () => {
    const { args } = await launchedWith();

    expect(args).toContain("--no-tools");
    expect(args).not.toContain("--tools");
  });

  it("does not continue, resume, fork or attach to an existing session", async () => {
    const { args } = await launchedWith();

    for (const flag of ["--continue", "-c", "--resume", "-r", "--session", "--session-id", "--fork"]) {
      expect(args).not.toContain(flag);
    }
  });

  it("appends the agent instructions to the system prompt and passes the task as the last argument", async () => {
    const task = `Review "$(touch pwned)" \`id\` & echo $HOME; done`;
    const invocation = await launchedWith({ task });

    expect(invocation.appendSystemPrompt.join("\n")).toContain(agent.instructions);
    expect(invocation.args).not.toContain("--system-prompt");
    expect(invocation.args.at(-1)).toContain(task);
  });

  it("runs the child in the requested working directory", async () => {
    const cwd = await makeTempDir();
    const standIn = await standInPi(completed("done"));

    await runAgent(options(standIn, { cwd }));

    expect((await standIn.readInvocation()).cwd).toBe(await realpath(cwd));
  });

  it("starts a separate process for every task", async () => {
    const standIn = await standInPi(completed("done"));

    await runAgent(options(standIn));
    const first = await standIn.readInvocation();
    await runAgent(options(standIn));
    const second = await standIn.readInvocation();

    expect(second.pid).not.toBe(first.pid);
    expect(second.appendSystemPrompt).toEqual(first.appendSystemPrompt);
  });
});

describe("runAgent isolation", () => {
  it("disables extensions, MCP, skills and prompt templates", async () => {
    const { args } = await launchedWith();

    expect(args).toEqual(
      expect.arrayContaining(["--no-extensions", "--no-mcp", "--no-skills", "--no-prompt-templates"]),
    );
  });

  it("keeps project instructions and loads no extension, skill or template explicitly", async () => {
    const { args } = await launchedWith();

    for (const flag of ["--no-context-files", "-nc", "--extension", "-e", "--skill", "--prompt-template"]) {
      expect(args).not.toContain(flag);
    }
  });
});

describe("runAgent outcomes", () => {
  it("returns the final reply exactly as written, including JSON text and surrounding whitespace", async () => {
    const reply = '  {"verdict":"pass","notes":["é","😀"]}\n\n';

    const result = await runAndReport(completed(reply));

    expect(result).toMatchObject({ status: "completed", output: reply });
  });

  it("returns the reply of the last assistant message after tool-using turns", async () => {
    const result = await runAndReport([
      {
        stdout: jsonl(
          assistantEnd("Let me look.", { stopReason: "toolUse" }),
          assistantEnd("All good."),
          agentEnd(),
          settled(),
        ),
      },
    ]);

    expect(result).toMatchObject({ status: "completed", output: "All good.", usage: { turns: 2 } });
  });

  it("waits through a retry after a failed attempt and returns the settled reply", async () => {
    const result = await runAndReport([
      {
        stdout: jsonl(
          assistantEnd("", { stopReason: "error", errorMessage: "529 overloaded" }),
          agentEnd(true),
          { type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 1, errorMessage: "529 overloaded" },
          { type: "auto_retry_end", success: true, attempt: 2 },
          assistantEnd("Recovered reply"),
          agentEnd(),
          settled(),
        ),
      },
    ]);

    expect(result).toMatchObject({ status: "completed", output: "Recovered reply", usage: { input: 20, turns: 2 } });
    expect(result.usage.cost).toBeCloseTo(0.02);
  });

  it("does not treat a reply followed by a retrying agent_end as final", async () => {
    const result = await runAndReport([{ stdout: jsonl(assistantEnd("Draft before compaction"), agentEnd(true)) }]);

    expect(result.status).toBe("failed");
    expect(result.output).toBeUndefined();
  });

  it("fails when the stream ends without agent_settled even after a final agent_end", async () => {
    const result = await runAndReport([{ stdout: jsonl(assistantEnd("Looks done"), agentEnd()) }]);

    expect(result).toMatchObject({ status: "failed", partialOutput: "Looks done" });
    expect(result.output).toBeUndefined();
    expect(result.error).toMatch(/incomplete/i);
  });

  it("fails with the model's error message when the model errors", async () => {
    const result = await runAndReport([
      {
        stdout: jsonl(assistantEnd("", { stopReason: "error", errorMessage: "529 overloaded" }), agentEnd(), settled()),
      },
    ]);

    expect(result.status).toBe("failed");
    expect(result.output).toBeUndefined();
    expect(result.error).toContain("529 overloaded");
  });

  it.each([[""], ["  \n"]])("fails when the final reply is empty (%j)", async (reply) => {
    const result = await runAndReport(completed(reply));

    expect(result.status).toBe("failed");
    expect(result.output).toBeUndefined();
    expect(result.error).toMatch(/empty/i);
  });

  it("fails when the stream contains a malformed JSON event, even if it later settles", async () => {
    const result = await runAndReport([
      { stdout: `{"type":"message_end","mess\n${jsonl(assistantEnd("Looks fine"), agentEnd(), settled())}` },
    ]);

    expect(result.status).toBe("failed");
    expect(result.output).toBeUndefined();
    expect(result.error).toMatch(/malformed/i);
  });

  it("fails on a nonzero exit even after a settled reply, reporting the exit code and stderr", async () => {
    const result = await runAndReport([...completed("Finished"), { stderr: "kaboom\n" }, { exit: 3 }]);

    expect(result.status).toBe("failed");
    expect(result.output).toBeUndefined();
    expect(result.error).toMatch(/exit.*3|3.*exit/i);
    expect(result.error).toContain("kaboom");
  });

  it("fails with the launch error when the pi executable cannot be started", async () => {
    const standIn = await standInPi([]);

    const result = await runAgent(options(standIn, { pi: { command: `${standIn.dir}/missing-pi`, args: [] } }));

    expect(result.status).toBe("failed");
    expect(result.output).toBeUndefined();
    expect(result.error).toContain("ENOENT");
  });

  it("does not start a child when already cancelled", async () => {
    const standIn = await standInPi(completed("done"));

    const result = await runAgent(options(standIn, { signal: AbortSignal.abort() }));

    expect(result.status).toBe("cancelled");
    expect(existsSync(standIn.invocationFile)).toBe(false);
  });
});

describe("runAgent cancellation and cleanup", () => {
  const partialWork: Step[] = [{ stdout: jsonl(assistantEnd("Half an answer")) }, { ready: true }, { hang: true }];

  async function cancelOnceReady(standIn: StandIn) {
    const controller = new AbortController();
    const running = runAgent(options(standIn, { signal: controller.signal }));
    await vi.waitFor(() => expect(existsSync(standIn.readyFile)).toBe(true), { timeout: 10_000 });
    controller.abort();
    return running;
  }

  it("ends the child and reports partial output and usage as cancelled, not as a reply", async () => {
    const standIn = await standInPi(partialWork);

    const result = await cancelOnceReady(standIn);

    expect(result).toMatchObject({
      status: "cancelled",
      partialOutput: "Half an answer",
      usage: { input: 10, output: 5, turns: 1 },
    });
    expect(result.output).toBeUndefined();
    await expectGone((await standIn.readInvocation()).pid);
  });

  it("ends the child's descendant commands when cancelled", async () => {
    const standIn = await standInPi([{ descendant: true }, ...partialWork]);

    await cancelOnceReady(standIn);

    await expectGone(await readPid(standIn.leafPidFile));
  });

  it.each([
    ["success", completed("done")],
    ["failure", [...completed("done"), { exit: 1 }]],
    ["cancellation", partialWork],
  ])("leaves no temporary files behind after %s", async (name, steps) => {
    const standIn = await standInPi(steps);
    const tmp = await makeTempDir();
    for (const variable of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(variable, tmp);

    await (name === "cancellation" ? cancelOnceReady(standIn) : runAgent(options(standIn)));

    expect(await readdir(tmp)).toEqual([]);
  });

  it("keeps partial output and usage when the child fails", async () => {
    const result = await runAndReport([{ stdout: jsonl(assistantEnd("Some findings")) }, { exit: 1 }]);

    expect(result).toMatchObject({
      status: "failed",
      partialOutput: "Some findings",
      usage: { input: 10, output: 5, turns: 1 },
    });
    expect(result.output).toBeUndefined();
  });
});
