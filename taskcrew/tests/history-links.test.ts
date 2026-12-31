import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { getAgentDir, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import taskcrew from "../index.js";
import { runAgent, type RunResult } from "../src/runner.js";
import { ENTER } from "./support/activity.js";
import { completed, failed } from "./support/delegation.js";
import { answerTo, openSavedPi, rewriteResults, scout } from "./support/display.js";
import { promptHeadless } from "./support/headless-pi.js";
import { closeView, numbersIn, openList, openTask, press } from "./support/history-view.js";
import { KEYS } from "./support/inspection.js";
import { liveAndResumed } from "./support/outcomes.js";
import { resultFor, saveChild } from "./support/saved-child.js";
import { writeFileIn } from "./support/temp-dir.js";

vi.mock("../src/runner.js");

const WITHHELD = "The conversation does not tell reliably what this task replied.";

/** Takes the place of the read tool, and passes what it should read on as one task or, separated by commas, several. */
const delegatingRead: ExtensionFactory = (pi) =>
  pi.registerTool({
    name: "read",
    label: "Read",
    description: "Delegates the reading",
    parameters: { type: "object", properties: { path: { type: "string" } } } as never,
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const tasks = (params as { path: string }).path.split(",").map(scout);
      const { result } = await ctx.executeTool("subagent", tasks.length > 1 ? { tasks } : tasks[0]!);
      return { content: result.content, details: {} };
    },
  });

const saveHistory = () =>
  writeFileIn(
    getAgentDir(),
    "taskcrew/settings.json",
    JSON.stringify({ history: { enabled: true }, subagentExecution: "foreground" }),
  );

const NOTE = "I will look at the callers next.";
const REDACTED = "Redacted by another extension.";
it.each([
  [REDACTED, "result", scout("Review auth"), 1],
  [WITHHELD, "result of a batch", { tasks: [scout("Review auth"), scout("Review billing")] }, 2],
])(
  "the history shows '%s' and what the agent said before, but not its reply, for a redacted %s",
  { timeout: 40_000 },
  async (shown, _redacted, call, started) => {
    const redact = rewriteResults("tool_result", () => REDACTED);
    const session = await openSavedPi({ extensions: [redact], size: { columns: 100, rows: 60 } });
    const { pi } = session;
    await saveHistory();
    await pi.delegate([call], started);
    for (const { options, finish } of pi.runs) {
      await saveChild(
        options,
        fauxAssistantMessage([fauxText(NOTE), fauxToolCall("read", {}, { id: "call" })], { stopReason: "toolUse" }),
        resultFor("call"),
        fauxAssistantMessage(answerTo(options.task)),
      );
      finish(completed(answerTo(options.task)));
    }
    await pi.parentReplied();

    await liveAndResumed(session, async (current) => {
      await openTask(current, 1);
      const log = await press(current, "h");
      expect(log).toContain(NOTE);
      expect(log).toContain(shown);
      expect(log).not.toContain(answerTo("Review auth"));
      await closeView(current);
    });
  },
);

it.each(["print", "rpc"] as const)(
  "a task that another tool delegates first after a resume in %s mode has a number and an outcome of its own",
  { timeout: 40_000 },
  async (mode) => {
    const { pi, file, resume } = await openSavedPi();
    await saveHistory();
    await pi.delegate([scout("Review auth")]);
    await saveChild(pi.runs[0]!.options);
    await pi.finish("Review auth", failed("Model overloaded"));
    await pi.parentReplied();
    await pi.close();

    vi.mocked(runAgent).mockImplementation(async (options) => {
      await saveChild(options);
      return completed("The finding");
    });
    const call = fauxToolCall("read", { path: "Review billing" });
    await promptHeadless(file, [call], { extensions: [taskcrew, delegatingRead], mode });

    const resumed = await resume();
    const rows = (await openList(resumed)).split("\n");
    expect(numbersIn(rows.join("\n"))).toEqual(["#2", "#1"]);
    expect(rows.find((row) => row.includes("#1"))).toContain("✗ Failed");
    expect(rows.find((row) => row.includes("#2"))).toContain("✓ Completed");
    await closeView(resumed);
    await openTask(resumed, 2);
    expect(await press(resumed, "p")).toContain("Review billing");
  },
);

it("a task that another tool delegated is listed with its outcome after a resume", { timeout: 40_000 }, async () => {
  const { pi, resume } = await openSavedPi({ extensions: [delegatingRead] });
  await saveHistory();
  await pi.delegate([{ path: "Review auth" }], 1);
  const session = await pi.runs[0]!.options.history!.startSession();
  await session!.complete();
  await pi.finish("Review auth", completed("The finding"));
  await pi.parentReplied();

  const resumed = await resume();

  expect(numbersIn(await openList(resumed))).toEqual(["#1"]);
  const opened = await openTask(resumed, 1);
  expect(opened).toContain("✓ Completed");
  expect(opened).toContain(WITHHELD);
});

const outcomes: [status: string, result: RunResult][] = [
  ["✓ Completed", completed("The finding")],
  ["✗ Failed", failed("The finding")],
];
it.each(outcomes)(
  "a task of another tool's batch that has left the board is '%s' in a view opened before and after the batch ends",
  { timeout: 40_000 },
  async (status, result) => {
    const { pi } = await openSavedPi({ extensions: [delegatingRead] });
    const settings = { maxBatchSize: 101, maxConcurrency: 101, history: { enabled: true } };
    await writeFileIn(getAgentDir(), "taskcrew/settings.json", JSON.stringify(settings));
    const others = Array.from({ length: 100 }, (_, index) => `Check part ${index + 1}`);
    await pi.delegate([{ path: ["Review auth", ...others].join(",") }], 101);
    const session = await pi.runs[0]!.options.history!.startSession();
    await session!.complete();
    await pi.finish("Review auth", result);

    async function expectOutcome() {
      const list = await openList(pi);
      expect(list).toMatch(/Session · 101\b/);
      const opened = await press(pi, ...Array<string>(100).fill(KEYS.down), ENTER);
      expect(opened).toMatch(/#1\b/);
      expect(opened).toContain(status);
      expect(opened).toContain(WITHHELD);
      expect(opened).not.toContain("The finding");
      await closeView(pi);
    }
    await expectOutcome();
    pi.runs.slice(1).forEach((run) => run.finish(completed("Checked.")));
    await pi.parentReplied();
    await expectOutcome();
  },
);

const partial: RunResult = { status: "cancelled", usage: completed("").usage, partialOutput: "The finding" };
const redactSaved = rewriteResults("message_end", () => REDACTED);
it.each<[status: string, received: string, result: RunResult, saysSo: boolean, extensions: ExtensionFactory[]]>([
  ["✓ Completed", "The finding", completed("The finding"), true, []],
  ["✗ Failed", "The finding", failed("The finding"), true, []],
  ["✓ Completed", REDACTED, completed("The finding"), true, [redactSaved]],
  ["⊘ Cancelled", "Cancelled before completion.", partial, false, []],
])(
  "a task of another tool on the board is '%s' without its reply in an open and a new view if the parent gets '%s'",
  { timeout: 40_000 },
  async (status, received, result, saysSo, extensions) => {
    const { pi } = await openSavedPi({ extensions: [delegatingRead, ...extensions] });
    await pi.delegate([{ path: "Review auth,Review billing" }], 2);
    await pi.report("Review auth", undefined, "The finding");
    expect(await openTask(pi, 1)).toContain("The finding");

    async function expectOutcome() {
      const opened = await press(pi);
      expect(opened).toContain(status);
      expect(opened.includes(WITHHELD)).toBe(saysSo);
      expect(opened).not.toContain("The finding");
    }
    await pi.finish("Review auth", result);
    await expectOutcome();
    await pi.finish("Review billing");
    await pi.parentReplied();
    await expectOutcome();
    await closeView(pi);
    await openTask(pi, 1);
    await expectOutcome();

    expect(JSON.stringify(pi.contexts.at(-1))).toContain(received);
  },
);
