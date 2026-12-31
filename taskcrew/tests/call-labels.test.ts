import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { SessionManager, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { expect, it, vi } from "vitest";
import { dispatchLine, renderCall } from "../src/renderer.js";
import { completionEntries, describeNumbers, NUMBERS_ENTRY, recordedCommands } from "../src/transcript.js";
import { ENTER } from "./support/activity.js";
import { observeConversation, waitForCompletion } from "./support/background-conversation.js";
import { completed, holdRuns, waitForStartedTasks, writeAgent } from "./support/delegation.js";
import { gate, openPiRunning, openSavedPi, scout, type Pi } from "./support/display.js";
import { KEYS, plain, scoutHome, taskView } from "./support/inspection.js";
import { namingTheme, styleOf } from "./support/layout.js";
import { withUnreadable } from "./support/outcomes.js";
import { suiteTimeout } from "./support/ownership.js";
import { patient } from "./support/readiness.js";
import { approvalDialog, expectReceipt, shellHome, shellSession } from "./support/shell-session.js";
import { within } from "./support/task-lifecycle.js";
import { withPendingWork } from "./support/temp-dir.js";

vi.mock("../src/runner.js");

const request = { agent: "scout", title: "Check auth", task: "Review auth" };
const notCallable = { toString: "text" };

it.each([
  ["throws when it is read", withUnreadable(request, "title")],
  ["cannot be turned into text", { ...request, title: notCallable }],
])("the label of a call has the number of a task whose title %s", (_name, damaged) => {
  const args = { tasks: [damaged, request] };

  expect(renderCall(args, { expanded: false, numbers: [3, 4] })).toEqual([
    "Crew member scout #3",
    "Crew member scout — Check auth",
  ]);
  expect(renderCall(args, { expanded: true, numbers: [3, 4] })).toEqual([
    "Crew member scout #3",
    "  Review auth",
    "Crew member scout — Check auth",
    "  Review auth",
  ]);
});

it("the label of a call leaves open which agent and instructions it has if these cannot be read", () => {
  const args = withUnreadable({ ...request, task: notCallable }, "agent");

  expect(renderCall(args, { expanded: true })).toEqual(["Crew member … — Check auth", "  …"]);
});

it.each([60, 110])("keeps the dispatch title visible for a long command in %i columns", (width) => {
  const command = `node check.cjs ${"📋".repeat(width)}`;
  const line = dispatchLine("Started command", command, "Run command", namingTheme, width);

  expect(visibleWidth(line)).toBeLessThanOrEqual(width);
  expect(plain([line])).toMatch(/^Started command node check\.cjs .*… — Run command$/);
  expect(styleOf("node check.cjs", line)?.color).toBe("accent");
  expect(styleOf("Run command", line)?.bold).toBe(true);
});

const commandTool = "taskcrew_command";

it.each([
  ["subagent", request, "before"],
  ["subagent", scout("Review auth"), "after"],
  [commandTool, { command: "printf proposed" }, "after"],
] as const)(
  "shows and clears the Pi approval for %s %j with a policy %s TaskCrew",
  suiteTimeout,
  async (tool, args, order) => {
    const decision = gate();
    const question = "Allow this call?";
    const policy: ExtensionFactory = (api) => {
      api.on("tool_call", async ({ toolName }, ctx) => {
        if (toolName !== tool) return;
        await ctx.ui.select(question, ["Continue", "Stop"]);
        await decision.opened;
        return { block: true, reason: "Policy refused the call" };
      });
    };
    const pi = await shellSession(await shellHome(), { [order]: [policy] });
    await withPendingWork(async (track) => {
      const turn = track(pi.prompt(fauxToolCall(tool, args)), async () => {
        decision.open();
        if (pi.screen().includes(question)) pi.press(KEYS.escape);
        await pi.session.abort();
      });
      await vi.waitFor(() => expect(pi.screen()).toContain(question), patient);
      const pending =
        tool === commandTool ? /Awaiting approval .*Command printf proposed/ : /Awaiting approval .*scout/;
      expect(pi.screen()).toMatch(pending);
      expect(pi.screen()).not.toContain("#1");
      pi.press(ENTER);
      await vi.waitFor(() => {
        expect(pi.screen()).not.toContain(question);
        expect(pi.screen()).not.toMatch(pending);
      }, patient);
      expect(pi.lifecycle.inspect(1)).toBeUndefined();
      decision.open();
      await within(turn, "denying the preflighted call");
      await vi.waitFor(() => expect(pi.screen()).toContain("Denied"), patient);
      expect(pi.lifecycle.inspect(1)).toBeUndefined();
    });
  },
);

it.each([true, false])(
  "distinguishes validation failure from crew refusal through the next turn (approved: %s)",
  suiteTimeout,
  async (approved) => {
    const home = await scoutHome();
    await writeAgent(join(home.cwd, ".pi", "agents"), "checker", ["tools: unsupported"]);
    const confirm = vi.fn(async () => approved);
    const pi = await shellSession(home, { after: [approvalDialog(confirm)] });
    const result = await pi.command("subagent", { ...request, agent: "checker" }, "invalid");
    expect(confirm).toHaveBeenCalledOnce();
    expect(result.text).toContain(approved ? "unsupported tool" : "requires user approval");
    const label = approved ? "Not started" : "Denied";
    const check = () =>
      expect(pi.screen().match(/(?:Not started|Denied|Dispatched) crew member checker/g)).toEqual([
        `${label} crew member checker`,
      ]);
    await vi.waitFor(check, patient);
    await pi.prompt();
    await vi.waitFor(() => expect(pi.screen()).toContain("Continue the conversation."), patient);
    check();
  },
);

it("keeps a refused execution labeled not started through the next turn", suiteTimeout, async () => {
  const pi = await shellSession(await shellHome({}));
  const result = await pi.command(commandTool, { command: "printf proposed" }, "off");
  expect(result).toMatchObject({ isError: true, text: expect.stringContaining("Off") });
  expect(pi.results[0]?.durationMs).toBeTypeOf("number");
  expect(pi.lifecycle.inspect(1)).toBeUndefined();
  const check = () => {
    expect(pi.screen().match(/Command not started printf proposed/g)).toHaveLength(1);
    expect(pi.screen()).not.toMatch(/(?:Preparing|Denied|Started) command/);
  };
  await vi.waitFor(check, patient);
  await pi.prompt();
  await vi.waitFor(() => expect(pi.screen()).toContain("Continue the conversation."), patient);
  check();
});

it("keeps the original command label after its output leaves the board", suiteTimeout, async () => {
  const pi = await shellSession(await shellHome());
  const result = await pi.command(commandTool, { command: "printf first" }, "original");
  expect(result.isError).toBe(false);
  const { board } = pi.lifecycle;
  for (let i = 0; i < 100; i++) board.set(taskView({ id: String(board.nextNumber()), status: "completed" }));
  expect(board.get("1")).toBeUndefined();
  await pi.prompt();
  await vi.waitFor(() => expect(pi.screen()).toContain("Continue the conversation."), patient);
  expect(pi.screen().match(/Started command printf first/g)).toHaveLength(1);
});

it("uses the command chosen by Pi hooks for the dispatch and result", suiteTimeout, async () => {
  const edit: ExtensionFactory = (api) => {
    api.on("tool_call", ({ toolName, input }) => {
      if (toolName === commandTool) Object.assign(input, { command: "printf edited", background: false });
    });
  };
  const pi = await shellSession(await shellHome(), { after: [edit] });
  const result = await pi.command(commandTool, { command: "printf proposed", background: true }, "edited");
  expect(result.isError).toBe(false);
  await vi.waitFor(() => expect(pi.screen()).toMatch(/Completed #1 +Command printf edited/), patient);
  expect(pi.screen()).toContain("Started command printf edited");
  expect(pi.screen()).not.toMatch(/printf proposed|\bBG\b/);
});

it.each([false, true])(
  "shows the executed background command live but restores only a verified proposal (edited: %s)",
  suiteTimeout,
  async (edited) => {
    const home = await shellHome();
    const sessionManager = SessionManager.create(home.cwd, join(home.agentDir, "sessions"));
    const proposed = ": proposed";
    const replacement = ": hook-private";
    const edit: ExtensionFactory = (api) => {
      api.on("tool_call", ({ toolName, input }) => {
        if (edited && toolName === commandTool) input.command = replacement;
      });
    };
    const observed = observeConversation();
    const pi = await shellSession(home, { sessionManager, after: [edit, observed.extension] });
    const call = fauxToolCall(commandTool, { command: proposed, background: true });
    pi.model.setResponses([
      fauxAssistantMessage(call, { stopReason: "toolUse" }),
      fauxAssistantMessage("Continuing."),
      fauxAssistantMessage("Received the command result."),
    ]);
    await withPendingWork(async (track) => {
      await track(pi.session.prompt("Start the check."), () => pi.session.abort());
      expectReceipt(await pi.result(call.id), 1);
      await waitForCompletion(observed, "Command #1 completed");
      await within(pi.session.waitForIdle(), "settling the background command notification");
      const label = edited ? replacement : proposed;
      await vi.waitFor(() => expect(pi.history()).toContain(`Command ${label} — Run command`), patient);
      expect(pi.history()).toContain(`Started command ${label}`);
    });
    await pi.close();

    const file = sessionManager.getSessionFile()!;
    expect(await readFile(file, "utf8")).not.toContain(replacement);
    const saved = SessionManager.open(file);
    const completions = completionEntries(saved.getBranch());
    expect(completions).toMatchObject([{ verified: true }]);
    expect(JSON.stringify(completions)).not.toContain(proposed);
    const resumed = await shellSession(home, { sessionManager: saved });
    const restored = edited ? "#1" : proposed;
    await vi.waitFor(() => expect(resumed.history()).toContain(`Command ${restored} — Run command`), patient);
    expect(resumed.history()).toContain(`Started command ${restored}`);
    if (edited) expect(resumed.history()).not.toContain(proposed);
  },
);

it.each(["completed", "background", "unrecorded"])(
  "does not show a restored %s command as preparing",
  suiteTimeout,
  async (state) => {
    const home = await scoutHome();
    const sessionManager = SessionManager.inMemory(home.cwd);
    const command = "printf restored";
    const call = fauxToolCall(commandTool, { command });
    const replyId = sessionManager.appendMessage(fauxAssistantMessage(call, { stopReason: "toolUse" }));
    const background = state === "background";
    if (state !== "unrecorded") {
      sessionManager.appendCustomEntry(
        NUMBERS_ENTRY,
        describeNumbers({ replyId, position: 0 }, [1], background, command),
      );
    }
    const details = background
      ? { background, tasks: [{ number: 1, status: "running" }] }
      : { task: 1, status: "completed" };
    sessionManager.appendMessage({
      role: "toolResult",
      toolName: commandTool,
      toolCallId: call.id,
      timestamp: Date.now(),
      isError: false,
      details,
      content: [
        { type: "text", text: background ? JSON.stringify(details) : "Command #1 completed (exit code 0).\nrestored" },
      ],
    });
    const pi = await shellSession(home, { sessionManager });
    await vi.waitFor(() => expect(pi.screen()).toContain("#1"), patient);
    expect(pi.screen()).not.toContain("Preparing command");
    if (state === "unrecorded") expect(pi.screen()).not.toContain("Started command");
    else expect(pi.screen()).toContain("Started command printf restored");
    if (background) {
      expect(pi.screen()).toMatch(/Started command .* BG/);
      expect(pi.screen()).toContain("Started in background · #1");
    }
  },
);

it("verifies saved start mode independently of an edited command without storing the replacement", () => {
  const session = SessionManager.inMemory("/project");
  const call = fauxToolCall(commandTool, { command: "printf proposed" });
  const replyId = session.appendMessage(fauxAssistantMessage(call, { stopReason: "toolUse" }));
  const record = describeNumbers({ replyId, position: 0 }, [1], true, "printf edited");
  session.appendCustomEntry(NUMBERS_ENTRY, record);
  const dispatch = () => recordedCommands(session)[0]?.dispatch;
  expect(JSON.stringify(record)).not.toContain("printf edited");
  expect(dispatch()).toEqual({ numbers: [1], background: true });
  record.background = false;
  expect(dispatch()).toEqual({ numbers: [1] });
});

it.each([false, true])(
  "updates the original background dispatch row after its acknowledgement and another turn (edited: %s)",
  suiteTimeout,
  async (edited) => {
    const startInBackground: ExtensionFactory = (api) => {
      api.on("tool_call", ({ input }) => {
        Object.assign(input, { background: true });
      });
    };
    const pi = await shellSession(await scoutHome(), { after: edited ? [startInBackground] : [] });
    const runs = holdRuns();
    await withPendingWork(async (track) => {
      const turn = track(pi.prompt(fauxToolCall("subagent", { ...request, background: !edited })), () =>
        pi.session.abort(),
      );
      await waitForStartedTasks(runs, 1);
      await within(turn, "acknowledging the queued crew member");
      await vi.waitFor(() => expect(pi.screen()).toMatch(/↳ Started in background · #1\b/), patient);
      await within(
        track(pi.prompt(), () => pi.session.abort()),
        "continuing the conversation",
      );
      expect(pi.screen()).not.toContain('"background":true');
      expect(pi.screen()).not.toContain("Dispatched crew member");

      runs[0]!.options.onStart?.();
      await vi.waitFor(() => expect(pi.screen()).toMatch(/Dispatched crew member scout — Check auth +BG/), patient);
      expect(pi.screen()).not.toMatch(/(?:Queued|Preparing) crew member scout/);
      runs[0]!.finish(completed("Authentication checked."));
    });
  },
);

it("acknowledges the whole moved batch in its original order", suiteTimeout, async () => {
  const pi = await shellSession(await scoutHome({ subagentExecution: "foreground" }));
  const runs = holdRuns();
  await withPendingWork(async (track) => {
    const tasks = [scout("Review cart"), scout("Review totals")];
    const turn = track(pi.prompt(fauxToolCall("subagent", { tasks })), () => pi.session.abort());
    await waitForStartedTasks(runs, 2);
    expect(pi.lifecycle.move(2)).toBe(true);
    await within(turn, "acknowledging the moved batch");
    await vi.waitFor(() => expect(pi.screen()).toContain("↳ Moved to background · #1, #2"), patient);
    expect(pi.screen()).not.toContain("Started in background");
    pi.model.setResponses([fauxAssistantMessage("Received both checks.")]);
    runs[1]!.finish(completed("Totals checked."));
    runs[0]!.finish({
      ...completed("Cart checked."),
      usage: { input: 6200, output: 380, cost: 0.0246, cacheRead: 0, cacheWrite: 0, turns: 1 },
    });
    await vi.waitFor(() => expect(pi.history()).toContain("Received both checks."), patient);
    await within(pi.session.waitForIdle(), "settling the moved batch's notification turn");
    const result = pi.history().split("Background results").at(-1)!;
    expect(result).toMatch(/#1 +Crew scout +\d+s · ↑6\.2k ↓380 · \$0\.0246\s+Cart checked\./);
    expect(result).toMatch(/#2 +Crew scout +\d+s\s+Totals checked\./);
  });
});

it("the updates that Pi passes on name the tool that a task uses, but not the file that the board shows", async () => {
  const updates: unknown[] = [];
  const pi = await openPiRunning([scout("Review auth")], {
    extensions: [
      (api) => {
        api.on("tool_execution_update", ({ partialResult }) => void updates.push(partialResult));
      },
    ],
  });

  pi.runs[0]!.options.onProgress!({
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 },
    output: "",
    tools: [{ name: "read", state: "running", label: "Read login.ts", args: "path: login.ts" }],
  });
  await pi.settle();

  expect((await pi.panes()).live).toContain("Read login.ts");
  expect(updates.at(-1)).toMatchObject({ content: [{ text: expect.stringContaining("read") }] });
  expect(JSON.stringify(updates)).not.toContain("login.ts");
});

it("a task keeps its number for good if Pi is killed while the task runs", suiteTimeout, async () => {
  const { pi, file, resume } = await openSavedPi();
  await pi.delegate([scout("Review auth")]);
  const saved = await readFile(file);
  await pi.close();
  await writeFile(file, saved);

  const resumed = await resume();
  const labels = async (shown: Pi) => (await shown.panes()).conversation.match(/(?:Crew|Preparing crew) member .*/g);
  expect(await labels(resumed)).toEqual(["Crew member scout #1"]);

  await resumed.delegate([scout("Review billing")]);
  expect(await labels(resumed)).toEqual(["Crew member scout #1", "Preparing crew member scout #2"]);

  resumed.command("/taskcrew");
  await vi.waitFor(() => expect(resumed.screen()).toContain("Task 1 of 1 · #2"), patient);
});
