import { join } from "node:path";
import {
  fauxAssistantMessage,
  fauxToolCall,
  getCurrentSystemPrompt,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { SessionManager, type ContextEvent, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { expect, it, onTestFinished, vi } from "vitest";
import * as processOwnership from "../src/process-ownership.js";
import { COMPLETION_MESSAGE, describeNumbers, NUMBERS_ENTRY, savedTasks } from "../src/transcript.js";
import { REPLY_WITHHELD } from "../src/verification.js";
import { ENTER } from "./support/activity.js";
import {
  backgroundScout,
  completionControls,
  crewConversation,
  observeConversation,
  outputControls,
  requestText,
  waitForCompletion,
} from "./support/background-conversation.js";
import {
  addedRequestText,
  expectBackgroundGuidance,
  expectNoBackgroundReminder,
  providerToolResult,
} from "./support/background-guidance.js";
import {
  completed,
  delegationHome,
  failed,
  globalAgentsDir,
  holdRuns,
  waitForStartedTasks,
  writeAgent,
} from "./support/delegation.js";
import { PARENT_REPLY, scout } from "./support/display.js";
import { KEYS, scoutHome } from "./support/inspection.js";
import { withUnreadable } from "./support/outcomes.js";
import { suiteTimeout } from "./support/ownership.js";
import { patient } from "./support/readiness.js";
import { saveChild } from "./support/saved-child.js";
import { expectReceipt, heldCommand, shellHome, shellSession } from "./support/shell-session.js";
import { within } from "./support/task-lifecycle.js";
import { withPendingWork, writeFileIn } from "./support/temp-dir.js";

vi.mock("../src/runner.js");

it.each(["intact", "changed by a context hook"] as const)(
  "checks requests with a forced system prompt when the acknowledgement is %s",
  suiteTimeout,
  async (receipt) => {
    const systemPrompt = "Use the project glossary.";
    const instructions: ExtensionFactory = (pi) => {
      pi.on("before_agent_start", () => ({ systemPrompt }));
      if (receipt !== "intact") {
        pi.on("context", ({ messages }) => ({
          messages: messages.map((message) =>
            message.role === "toolResult" && message.toolName === "subagent"
              ? {
                  ...message,
                  content: [{ type: "text", text: '{"background":true,"tasks":[{"number":1,"status":"completed"}]}' }],
                }
              : message,
          ),
        }));
      }
    };
    const pi = await shellSession(await scoutHome(), { after: [instructions] });
    const runs = holdRuns();
    await pi.prompt();
    await withPendingWork(async (track) => {
      const call = fauxToolCall("subagent", { ...scout("Check independently."), background: true }, { id: "review" });
      await track(pi.prompt(call), pi.close);
      await waitForStartedTasks(runs, 1);
      const [before, after] = pi.requests;
      expect(getCurrentSystemPrompt(after!.messages)).toBe(systemPrompt);
      const added = addedRequestText(before!, after!);
      if (receipt === "intact") {
        expectBackgroundGuidance(added, "reminder with a forced system prompt");
      } else {
        expect(providerToolResult(after!, "review").content).toMatchObject([
          { text: expect.stringContaining('"completed"') },
        ]);
        expectNoBackgroundReminder(added);
      }

      await track(pi.prompt(), pi.close);
      expectNoBackgroundReminder(addedRequestText(before!, pi.requests.at(-1)!));
    });
  },
);

it.each([
  ["turn_end", "toolCallId"],
  ["turn_end", "isError"],
  ["context_with_system", "timestamp"],
  ["context_with_system", "content"],
] as const)(
  "continues without a reminder when %s sees a background acknowledgement with unreadable %s",
  suiteTimeout,
  async (hook, path) => {
    type Message = ContextEvent["messages"][number];
    const originals = new WeakMap<Message, Message>();
    let restoreResult: (() => void) | undefined;
    const damage: ExtensionFactory = (pi) => {
      if (hook === "turn_end") {
        pi.on(hook, ({ toolResults }) => {
          const result = toolResults[0];
          if (!result) return;
          toolResults[0] = withUnreadable(result, path);
          restoreResult = () => (toolResults[0] = result);
        });
      } else {
        pi.on(hook, ({ messages }) => ({
          messages: messages.map((message) => {
            if (message.role !== "toolResult") return message;
            const changed = withUnreadable(message, path);
            originals.set(changed, message);
            return changed;
          }),
        }));
      }
    };
    const restore: ExtensionFactory = (pi) => {
      pi.on("turn_end", () => {
        restoreResult?.();
        restoreResult = undefined;
      });
      pi.on("context_with_system", ({ messages }) => ({
        messages: messages.map((message) => originals.get(message) ?? message),
      }));
    };
    const pi = await shellSession(await scoutHome({ subagentExecution: "background" }), {
      mode: "rpc",
      before: [damage],
      after: [restore],
    });
    const onError = vi.fn();
    await pi.session.bindExtensions({ onError });
    holdRuns();
    await pi.prompt();
    await withPendingWork(async (track) => {
      const call = fauxToolCall("subagent", scout("Check independently."), { id: "review" });
      await within(track(pi.prompt(call), pi.close), "the request after the synthetic acknowledgement");
      const [before, after] = pi.requests;
      expect(providerToolResult(after!, "review").content).toMatchObject([
        { text: expect.stringContaining('"background":true') },
      ]);
      expectNoBackgroundReminder(addedRequestText(before!, after!));
      expect(onError).not.toHaveBeenCalled();
    });
  },
);

it(
  "decodes safe saved batch replies but withholds them after filtering, edits or task number conflicts",
  suiteTimeout,
  async () => {
    const home = await delegationHome({ history: { enabled: true, retentionDays: 1 } });
    await writeAgent(globalAgentsDir(home), "scout");
    const manager = SessionManager.create(home.cwd, join(home.agentDir, "sessions"));
    const marker = "Verified batch reply";
    const reply = `${marker} ${completionControls.join("")} still readable`;
    const failure = `Task error\x1b[?25l\x90diagnostic\x9c still readable`;
    const replacement = "Removed by another extension";
    let filter = false;
    const filterCompletion: ExtensionFactory = (pi) => {
      pi.on("context", ({ messages }) =>
        filter
          ? {
              messages: messages.map((message) =>
                message.role === "custom" && message.customType === COMPLETION_MESSAGE
                  ? { ...message, content: replacement }
                  : message,
              ),
            }
          : undefined,
      );
    };
    const {
      runtime: { session },
      model,
      close,
    } = await crewConversation(home, manager, [filterCompletion]);
    const runs = holdRuns();
    const response = vi.fn((_request: TranscriptContext) => fauxAssistantMessage("Received the update."));
    model.setResponses([
      fauxAssistantMessage(fauxToolCall("subagent", { tasks: [scout("One"), scout("Two")], background: true }), {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage(PARENT_REPLY),
      response,
    ]);
    await withPendingWork(async (track) => {
      await track(session.prompt("Start two checks."), close);
      await waitForStartedTasks(runs, 2);
      await saveChild(runs[0]!.options, fauxAssistantMessage(reply));
      await saveChild(runs[1]!.options, fauxAssistantMessage("No final reply."));
      runs[1]!.finish(failed(failure));
      runs[0]!.finish(completed(reply));
      await vi.waitFor(() => expect(response).toHaveBeenCalledOnce());
      await within(session.waitForIdle(), "settling the notification turn");
      const live = requestText(response.mock.calls[0]![0]);
      expect(live).toContain(JSON.stringify(reply));
      expect(live).toContain(JSON.stringify(failure));
      const restored = savedTasks(SessionManager.open(manager.getSessionFile()!));
      expect(restored).toMatchObject([
        { status: "completed", output: expect.stringMatching(/Verified batch reply +still readable/) },
        { status: "failed", error: expect.stringMatching(/Task error +still readable/) },
      ]);
      expect(`${restored[0]!.output}${restored[1]!.error}`).not.toMatch(outputControls);

      const assertWithheld = async () => {
        response.mockClear();
        model.setResponses([response]);
        await track(session.prompt("Continue."), close);
        const output = requestText(response.mock.calls[0]![0]);
        expect(output).not.toContain(marker);
        expect(output).not.toContain(replacement);
        expect(output).toContain(REPLY_WITHHELD);
        expect(output).toContain("Crew task #1 completed");
        expect(output).toContain("Crew task #2 failed");
      };
      filter = true;
      await assertWithheld();
      filter = false;
      const entry = manager
        .getEntries()
        .find((entry) => entry.type === "custom_message" && entry.customType === COMPLETION_MESSAGE)!;
      const launch = manager
        .getEntries()
        .find((entry) => entry.type === "custom" && entry.customType === NUMBERS_ENTRY);
      if (launch?.type !== "custom") throw new Error("Missing task numbers");
      const { numbers } = launch.data as { numbers: number[] };
      const checkDispute = async () => {
        await assertWithheld();
        expect(savedTasks(manager)).toMatchObject([
          { status: "completed", output: REPLY_WITHHELD },
          { status: "failed", output: REPLY_WITHHELD },
        ]);
      };
      numbers.reverse();
      await checkDispute();
      numbers.reverse();
      const beforeCollision = manager.getLeafId()!;
      for (const number of numbers) {
        manager.appendCustomEntry(NUMBERS_ENTRY, describeNumbers(undefined, [number], true));
        await checkDispute();
        manager.branch(beforeCollision);
      }
      manager.appendContextEdit(entry.id, { content: replacement });
      await checkDispute();
    });
  },
);

it.each(["branch summary", "edited preparation", "compaction", "split-turn compaction"] as const)(
  "withholds disputed output from Pi's native %s without changing saved completions",
  suiteTimeout,
  async (summary) => {
    const home = await scoutHome();
    const manager = SessionManager.inMemory(home.cwd);
    const verified = "Verified diagnostic";
    const disputed = "Disputed diagnostic";
    const replacement = "Unverified replacement";
    const modify: ExtensionFactory = (pi) => {
      pi.on("session_before_tree", ({ preparation: { entriesToSummarize } }) => {
        if (summary !== "edited preparation") return;
        for (const [index, entry] of entriesToSummarize.entries()) {
          if (entry.type === "custom_message" && JSON.stringify(entry.content).includes(disputed)) {
            entriesToSummarize[index] = { ...entry, content: replacement };
          }
        }
      });
      pi.on("message_end", ({ message }) => {
        if (
          message.role !== "custom" ||
          message.customType !== COMPLETION_MESSAGE ||
          !JSON.stringify(message.content).includes(disputed)
        )
          return;
        if (summary === "compaction") return { message: { ...message, content: replacement } };
        if (summary === "split-turn compaction") return { message: { ...message, details: undefined } };
      });
    };
    const { session, model, close } = await shellSession(home, {
      sessionManager: manager,
      mode: "rpc",
      before: [modify],
    });
    const runs = holdRuns();
    const automatic = vi.fn((_request: TranscriptContext) =>
      fauxAssistantMessage("I received the task update. ".repeat(12)),
    );
    const summarize = vi.fn((_request: TranscriptContext) => fauxAssistantMessage("Diagnostic work finished."));
    model.setResponses([fauxAssistantMessage("Ready.")]);
    await withPendingWork(async (track) => {
      await track(session.prompt("Start here."), close);
      const common = manager.getLeafId()!;
      for (const [index, marker] of [verified, disputed].entries()) {
        automatic.mockClear();
        model.setResponses([
          fauxAssistantMessage(backgroundScout("Collect diagnostics."), { stopReason: "toolUse" }),
          fauxAssistantMessage(PARENT_REPLY),
          automatic,
        ]);
        await track(session.prompt("Run the check in the background."), close);
        await waitForStartedTasks(runs, index + 1);
        runs[index]!.finish(completed(`${marker} ${completionControls.join("")} still readable`));
        await vi.waitFor(() => expect(automatic).toHaveBeenCalledOnce());
        await within(session.waitForIdle(), "settling the notification turn");
      }
      if (summary === "branch summary") {
        const entry = manager
          .getEntries()
          .findLast((entry) => entry.type === "custom_message" && entry.customType === COMPLETION_MESSAGE)!;
        manager.appendContextEdit(entry.id, { content: replacement });
      } else if (summary === "compaction") {
        model.setResponses([fauxAssistantMessage("Ready to compact.")]);
        await track(session.prompt("Keep this unrelated follow-up in the conversation. ".repeat(12)), close);
      }
      const entries = structuredClone(manager.getEntries());
      model.setResponses([summarize, summarize]);
      if (summary === "branch summary" || summary === "edited preparation") {
        expect(await track(session.navigateTree(common, { summarize: true }), close)).toMatchObject({
          cancelled: false,
          summaryEntry: { type: "branch_summary", fromHook: false },
        });
      } else {
        vi.spyOn(session.settingsManager, "getCompactionKeepRecentTokens").mockReturnValue(32);
        await track(session.compact(), close);
        expect(manager.getLeafEntry()).toMatchObject({ type: "compaction", fromHook: false });
      }
      expect(summarize).toHaveBeenCalledTimes(summary === "split-turn compaction" ? 2 : 1);
      const inputs = summarize.mock.calls.map(([request]) => requestText(request));
      expect(inputs[0]).toMatch(/Verified diagnostic +still readable/);
      expect(inputs.at(-1)).toContain("Crew task #2 completed");
      expect(inputs.at(-1)).toContain(REPLY_WITHHELD);
      for (const input of inputs) {
        expect(input).not.toContain(disputed);
        expect(input).not.toContain(replacement);
        expect(input).not.toMatch(outputControls);
      }
      expect(manager.getEntries().slice(0, entries.length)).toEqual(entries);
    });
  },
);

function inspectorScreen(pi: Pick<Awaited<ReturnType<typeof shellSession>>, "screen">) {
  const screen = pi.screen();
  return screen.slice(Math.max(0, screen.indexOf("← Conversation")));
}

it(
  "withholds the live inspector reply when completion evidence is removed with history off",
  suiteTimeout,
  async () => {
    const marker = "Unverified live inspector reply";
    const modify: ExtensionFactory = (pi) => {
      pi.on("message_end", ({ message }) => {
        if (message.role === "custom" && message.customType === COMPLETION_MESSAGE) {
          return { message: { ...message, details: undefined } };
        }
      });
    };
    const observed = observeConversation();
    const pi = await shellSession(await scoutHome(), { after: [modify, observed.extension] });
    const runs = holdRuns();
    await withPendingWork(async (track) => {
      await track(pi.prompt(backgroundScout("Check independently.")), pi.close);
      await waitForStartedTasks(runs, 1);
      runs[0]!.finish(completed(marker));
      await waitForCompletion(observed, marker);
      await within(pi.session.waitForIdle(), "settling the notification turn");
      const opening = track(pi.session.prompt("/taskcrew"), pi.close);
      await vi.waitFor(() => {
        const inspector = inspectorScreen(pi);
        expect(inspector).toContain("Task 1 of 1 · #1");
        expect(inspector).toContain("Completed");
        expect(inspector).toContain(REPLY_WITHHELD);
        expect(inspector).not.toContain(marker);
      });
      pi.press(KEYS.escape);
      await opening;
    });
  },
);

it("opens /taskcrew newest first with a verified background task selected", suiteTimeout, async () => {
  const observed = observeConversation();
  const pi = await shellSession(await scoutHome(), { after: [observed.extension] });
  const runs = holdRuns();
  const reply = "Verified background reply";
  await withPendingWork(async (track) => {
    const turn = track(
      pi.prompt(fauxToolCall("subagent", scout("Check the foreground.")), backgroundScout("Check in the background.")),
      pi.close,
    );
    await waitForStartedTasks(runs, 2);
    runs[0]!.finish(completed("Foreground reply"));
    await turn;
    runs[1]!.finish(completed(reply));
    await waitForCompletion(observed, reply);
    await within(pi.session.waitForIdle(), "settling the notification turn");

    const opening = track(pi.session.prompt("/taskcrew"), pi.close);
    await vi.waitFor(() => expect(inspectorScreen(pi)).toContain("1 of 2 · Newest first"), patient);
    const list = inspectorScreen(pi);
    expect(list.match(/#\d+/g)).toEqual(["#2", "#1"]);
    expect(list).toMatch(/^› #2\b/m);
    pi.press(ENTER);
    await vi.waitFor(() => {
      const inspector = inspectorScreen(pi);
      expect(inspector).toContain("Task 1 of 2 · #2");
      expect(inspector).toContain(reply);
    }, patient);
    pi.press(KEYS.escape);
    pi.press(KEYS.escape);
    await opening;
  });
});

it("does not launch a background command if Pi cannot save its task number", suiteTimeout, async () => {
  const home = await shellHome();
  const sessionManager = SessionManager.inMemory(home.cwd);
  const pi = await shellSession(home, { sessionManager });
  const save = sessionManager.appendCustomEntry.bind(sessionManager);
  const append = vi.spyOn(sessionManager, "appendCustomEntry").mockImplementation((type, data) => {
    if (type === NUMBERS_ENTRY) throw new Error("cannot save command number");
    return save(type, data);
  });
  onTestFinished(() => void append.mockRestore());
  const launch = vi.spyOn(processOwnership, "ownedLaunch");
  onTestFinished(() => void launch.mockRestore());

  const result = await pi.command("taskcrew_command", { command: ":", background: true }, "unsaved");
  expect(result).toMatchObject({ isError: true, text: expect.stringContaining("cannot save command number") });
  await expect(within(pi.lifecycle.wait(1), "the unsaved command")).resolves.toMatchObject({ status: "cancelled" });
  expect(launch).not.toHaveBeenCalled();
});

it("shows the launch diagnostic when a background command never reached its receipt", suiteTimeout, async () => {
  const pi = await shellSession(await shellHome());
  const launch = vi.spyOn(processOwnership, "ownedLaunch").mockImplementation(() => {
    throw new Error("Process ownership setup unavailable");
  });
  onTestFinished(() => void launch.mockRestore());
  const result = await pi.command("taskcrew_command", { command: ":", background: true }, "launch");
  expect(result.isError).toBe(true);
  expect(launch).toHaveBeenCalledOnce();
  await withPendingWork(async (track) => {
    const opening = track(pi.session.prompt("/taskcrew"), pi.close);
    await vi.waitFor(
      () =>
        expect(inspectorScreen(pi)).toMatch(/Error: Could not safely launch[^]*Process ownership setup\s+unavailable/),
      patient,
    );
    expect(inspectorScreen(pi)).not.toContain("completion could not be verified");
    pi.press(KEYS.escape);
    await opening;
  });
});

it.each(["missing", "mismatched", "modified", "intact"] as const)(
  "shows running command output and verifies settled inspector output with %s completion evidence",
  suiteTimeout,
  async (evidence) => {
    const home = await shellHome();
    const progress = "Live command progress";
    const output = "Final command diagnostic";
    const replacement = "Another extension withheld the command diagnostic";
    const modify: ExtensionFactory = (pi) => {
      pi.on("message_end", ({ message }) => {
        if (message.role !== "custom" || message.customType !== COMPLETION_MESSAGE) return;
        if (evidence === "modified") return { message: { ...message, content: replacement } };
        if (evidence === "missing") return { message: { ...message, details: undefined } };
        if (evidence === "mismatched") return { message: { ...message, details: "other-completion" } };
      });
    };
    const observed = observeConversation();
    const pi = await shellSession(home, { after: [modify, observed.extension] });
    // The inspector shows the command itself, so only its output should contain the markers.
    await writeFileIn(home.cwd, "diagnostic.json", JSON.stringify({ progress, output }));
    const work = heldCommand(
      home.cwd,
      "diagnostic",
      'const { progress, output } = require("./diagnostic.json"); console.log(progress);',
      "console.log(output); process.exitCode = 7;",
    );
    await withPendingWork(async (track) => {
      const turn = pi.startCommand(
        track,
        "taskcrew_command",
        { command: work.command, background: true },
        "diagnostic",
        work.release,
      );
      const task = expectReceipt(await pi.result("diagnostic"));
      await turn;
      const opening = track(pi.session.prompt("/taskcrew"), pi.close);
      await vi.waitFor(() => {
        const inspector = inspectorScreen(pi);
        expect(inspector).toContain(`Task 1 of 1 · #${task}`);
        expect(inspector).toContain("Running");
        expect(inspector).toContain(progress);
        expect(inspector).not.toContain(output);
      }, patient);

      await work.release();
      await waitForCompletion(observed, evidence === "modified" ? replacement : output);
      await within(pi.session.waitForIdle(), "settling the command completion turn");
      await vi.waitFor(() => {
        const inspector = inspectorScreen(pi);
        expect(inspector).toContain(`Task 1 of 1 · #${task}`);
        expect(inspector).toContain("Failed");
        if (evidence === "intact") {
          expect(inspector).toContain(progress);
          expect(inspector).toContain(output);
          expect(inspector).toContain("Error: Command exited with code 7.");
          expect(inspector).not.toContain("Command output is unavailable");
        } else {
          expect(inspector).toContain("Command output is unavailable");
          expect(inspector).not.toContain(progress);
          expect(inspector).not.toContain(output);
          expect(inspector).not.toContain("Command exited with code 7.");
          expect(inspector).not.toContain(replacement);
        }
      }, patient);
      pi.press(KEYS.escape);
      await opening;
    });
  },
);
