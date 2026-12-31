import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { renderCommandResult, renderGroup } from "../src/renderer.js";
import { plain } from "./support/inspection.js";
import { namingTheme } from "./support/layout.js";
import type { RunResult } from "../src/runner.js";
import { describeNumbers, NUMBERS_ENTRY, savedResults } from "../src/transcript.js";
import { requestText } from "./support/background-conversation.js";
import { answerRuns, completed, failed, globalAgentsDir, writeAgent } from "./support/delegation.js";
import {
  answerTo,
  countsIn,
  expectOneGroup,
  onlyGroup,
  openPiRunning,
  overlappingCalls,
  rewriteResults,
  rowsOf,
  scout,
  sequence,
  shownGroups,
  tasks,
} from "./support/display.js";
import { suiteTimeout } from "./support/ownership.js";
import { patient } from "./support/readiness.js";
import { resultFor } from "./support/saved-child.js";
import { managedCommands, shellHome, shellSession } from "./support/shell-session.js";

vi.mock("../src/runner.js");

const command = (command: string) => fauxToolCall("taskcrew_command", { command });

it.each(["Command #1 failed (100 ms, exit code 1).", "Command #2 completed.", "Command #1 completed (exit code 1)."])(
  "does not confirm success against %s",
  (heading) => {
    const call = command("npm test");
    const session = SessionManager.inMemory("/project");
    const replyId = session.appendMessage(fauxAssistantMessage(call, { stopReason: "toolUse" }));
    const dispatch = describeNumbers({ replyId, position: 0 }, [1], false, "npm test");
    session.appendCustomEntry(NUMBERS_ENTRY, dispatch);
    const result = {
      details: { task: 1, status: "completed" },
      content: [{ type: "text" as const, text: `${heading}\nHook replacement` }],
    };
    session.appendMessage(resultFor(call.id, call.name, result));
    const group = savedResults({ replyId, calls: [call], entries: session.getBranch() });
    const inline = renderCommandResult(result, dispatch, true, namingTheme);
    for (const text of [plain(inline.render(110)), plain(renderGroup(group, { expanded: true }))]) {
      expect(text).toContain("Hook replacement");
      expect(text).not.toMatch(/Results.*1 completed|✓ Completed/);
    }
  },
);

it("groups commands around a crew reply in call order without restoring filtered output", suiteTimeout, async () => {
  const home = await shellHome({ ...managedCommands, subagentExecution: "foreground" });
  await writeAgent(globalAgentsDir(home), "scout");
  answerRuns(() => completed("Review ready"));
  const sessionManager = SessionManager.create(home.cwd, join(home.agentDir, "sessions"));
  const filter = rewriteResults("message_end", (text) => (text.includes("private output") ? "Filtered result" : text));
  const pi = await shellSession(home, { sessionManager, after: [filter] });
  pi.resize({ columns: 110, rows: 44 });
  await pi.prompt(
    command("printf 'private %s' output"),
    fauxToolCall("subagent", scout("Check cart")),
    command("exit 7"),
  );
  const request = requestText(pi.requests.at(-1)!);
  expect(request).toContain("Filtered result");
  expect(request).not.toMatch(/TASKCREW  Results|private output/);
  expect(request).toMatch(/Review ready[\s\S]*Command #\d+ failed .*exit code 7/);
  const check = (text: string) => {
    expect(text.match(/TASKCREW +Results/g)).toHaveLength(1);
    expect(text).toContain("2 completed · 1 failed");
    const rows = ["Filtered result", "Review ready", "exit code 7"];
    expect(sequence(text, rows)).toEqual(rows);
    expect(text).not.toContain("private output");
    expect(text.match(/(?:Completed|Failed) #\d+ +(?:Command|Crew)/g)).toHaveLength(3);
  };
  await vi.waitFor(() => check(pi.screen()), patient);
  await pi.prompt();
  await vi.waitFor(() => expect(pi.screen()).toContain("Continue the conversation."), patient);
  check(pi.screen());
  await pi.close();
  const resumed = await shellSession(home, { sessionManager: SessionManager.open(sessionManager.getSessionFile()!) });
  await vi.waitFor(() => check(resumed.history()), patient);
});

it.each([60, 110])("recovers one command group and a separate receipt in %i columns", suiteTimeout, async (columns) => {
  const home = await shellHome({});
  const sessionManager = SessionManager.inMemory(home.cwd);
  const calls = [command("echo '  '\nid"), command("sleep 5"), command("pwd")];
  const replyId = sessionManager.appendMessage(fauxAssistantMessage(calls, { stopReason: "toolUse" }));
  for (const [position, call] of calls.entries()) {
    const number = position + 1;
    const background = number === 2;
    sessionManager.appendCustomEntry(
      NUMBERS_ENTRY,
      describeNumbers({ replyId, position }, [number], background, String(call.arguments.command)),
    );
    const details = background
      ? { background, tasks: [{ number, status: "running" }] }
      : { task: number, status: "completed" };
    const text = background ? JSON.stringify(details) : number === 1 ? "Command #1 completed.\nExcerpt 1" : "Excerpt 3";
    sessionManager.appendMessage(resultFor(call.id, call.name, { details, content: [{ type: "text", text }] }));
  }
  const pi = await shellSession(home, { sessionManager });
  pi.resize({ columns, rows: 44 });
  const check = () => {
    const text = pi.screen();
    expect(text.match(/TASKCREW +Results/g)).toHaveLength(1);
    expect(text).toContain("2 completed");
    expect(text.match(/Started in background · #2/g)).toHaveLength(1);
    expect(text.match(/echo '  ' ↵ id/g)).toHaveLength(2);
    expect(sequence(text, ["Excerpt 1", "Excerpt 3"])).toEqual(["Excerpt 1", "Excerpt 3"]);
    expect(text).not.toContain('"background":true');
  };
  await vi.waitFor(check, patient);
  await pi.prompt();
  await vi.waitFor(() => expect(pi.screen()).toContain("Continue the conversation."), patient);
  check();
});

const longReply = (topic: string) => [
  `${topic} summary`,
  ...[1, 2, 3, 4].map((detail) => `${topic} detail ${detail} ${"and so on ".repeat(8)}`),
  `${topic} conclusion`,
];

describe("a completion group", { timeout: 20_000 }, () => {
  it("previews the start of each reply, and shows all of it while expanded", async () => {
    const pi = await openPiRunning(overlappingCalls);
    const topics = ["auth", "billing", "cache"];
    for (const topic of topics) await pi.finish(`Review ${topic}`, completed(longReply(topic).join("\n")));
    await pi.parentReplied();
    const parts = topics.flatMap((topic) => ["summary", "detail 3", "conclusion"].map((part) => `${topic} ${part}`));
    const shown = async () => (await shownGroups(pi)).map((group) => sequence(group, parts));

    const previews = topics.map((topic) => `${topic} summary`);
    expect(await shown()).toEqual([previews]);
    await pi.toggleExpansion();
    expect(await shown()).toEqual([parts]);
    await pi.toggleExpansion();
    expect(await shown()).toEqual([previews]);
  });

  it("shows completed, failed and cancelled tasks of a batch and of single calls together", async () => {
    const calls = [{ tasks: tasks.slice(0, 2).map(scout) }, ...tasks.slice(2).map(scout)];
    const pi = await openPiRunning(calls, { started: 4 });
    await pi.finish("Review auth", completed("Tokens expire late"));
    await pi.finish("Review billing", failed("Model overloaded"));
    await pi.finish("Review cache", { ...failed("Stopped early"), status: "cancelled" });
    await pi.finish("Review docs", completed("Links work"));
    await pi.parentReplied();

    for (const _view of ["collapsed", "expanded"]) {
      const group = await onlyGroup(pi);
      expect(countsIn(group)).toContain(4);
      expect(rowsOf("Review auth", group)).toMatch(/(completed|✓)[^]*Tokens expire late/);
      expect(rowsOf("Review billing", group)).toMatch(/(failed|✗)[^]*Model overloaded/);
      expect(rowsOf("Review cache", group)).toMatch(/cancelled|⊘/);
      expect(rowsOf("Review docs", group)).toMatch(/(completed|✓)[^]*Links work/);
      expect(sequence(group, ["Model overloaded"])).toHaveLength(1);
      await pi.toggleExpansion();
    }
  });

  it("is also shown for a single call", async () => {
    const pi = await openPiRunning([scout("Review auth")]);
    await pi.finish("Review auth");
    await pi.parentReplied();

    expect(countsIn(await expectOneGroup(pi, [answerTo("Review auth")]))).toContain(1);
  });

  it("keeps the usage and cost of each task available while expanded, whatever its outcome", async () => {
    const pi = await openPiRunning([{ tasks: overlappingCalls }], { started: 3 });
    const outcomes: RunResult[] = [
      completed("Tokens expire late"),
      failed("Model overloaded"),
      { ...failed("Stopped early"), status: "cancelled" },
    ];
    for (const [index, outcome] of outcomes.entries()) {
      const usage = { ...outcome.usage, input: 1200 + index * 1000, output: 345, cost: 0.11 * (index + 1) };
      await pi.finish(tasks[index]!, { ...outcome, usage });
    }
    await pi.parentReplied();
    await pi.toggleExpansion();

    const group = await onlyGroup(pi);
    expect(rowsOf("Review auth", group)).toMatch(/1\.2k[^]*345[^]*\$0\.11/);
    expect(rowsOf("Review billing", group)).toMatch(/2\.2k[^]*345[^]*\$0\.22/);
    expect(rowsOf("Review cache", group)).toMatch(/3\.2k[^]*345[^]*\$0\.33/);
  });
});
