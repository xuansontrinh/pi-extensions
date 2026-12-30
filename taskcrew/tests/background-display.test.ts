import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, type TranscriptContext } from "@earendil-works/pi-ai";
import {
  createAgentSessionRuntime,
  InteractiveMode,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  backgroundScout,
  completionControls,
  completionMessages,
  messageText,
  observeConversation,
  outputControls,
  requestText,
  waitForCompletion,
} from "./support/background-conversation.js";
import { completed, failed, holdRuns, waitForStartedTasks } from "./support/delegation.js";
import { memoryTerminal } from "./support/display.js";
import { scoutHome } from "./support/inspection.js";
import { createOfflineSession } from "./support/offline-pi.js";
import { suiteTimeout } from "./support/ownership.js";
import { expectReceipt, heldCommand, shellHome, shellSession } from "./support/shell-session.js";
import { within } from "./support/task-lifecycle.js";
import { withPendingWork, writeFileIn } from "./support/temp-dir.js";

vi.mock("../src/runner.js");

const output = `Verified report\nReview${completionControls.join("")} finished`;
const readable = /Review[^\r\n]* finished/;
const wide = { columns: 300, rows: 35 };

async function displayCompletion(kind: "crew reply" | "crew error" | "command excerpt") {
  const observed = observeConversation();
  const home = kind === "command excerpt" ? await shellHome() : await scoutHome();
  const manager = SessionManager.create(home.cwd, join(home.agentDir, "sessions"));
  const pi = await shellSession(home, { sessionManager: manager, after: [observed.extension] });
  await withPendingWork(async (track) => {
    if (kind === "command excerpt") {
      const file = await writeFileIn(home.cwd, "command-output.txt", output);
      const work = heldCommand(
        home.cwd,
        "display",
        "",
        `process.stdout.write(fs.readFileSync(${JSON.stringify(file)}));`,
      );
      const turn = pi.startCommand(
        track,
        "taskcrew_command",
        { command: work.command, background: true },
        "display",
        work.release,
      );
      const task = expectReceipt(await pi.result("display"));
      await turn;
      await work.release();
      await within(pi.lifecycle.wait(task), "the command finishing");
    } else {
      const runs = holdRuns();
      await track(pi.prompt(backgroundScout("Check independently.")), () => pi.session.abort());
      await waitForStartedTasks(runs, 1);
      runs[0]!.finish(kind === "crew error" ? failed(output) : completed(output));
    }
    await waitForCompletion(observed, "Verified report");
    await within(pi.session.waitForIdle(), "settling the notification turn");
  });
  return { pi, home, file: manager.getSessionFile()! };
}

function expectNoLiveControls(written: string) {
  expect([...completionControls, "\x9b"].filter((control) => written.includes(control))).toEqual([]);
}

describe.each(["crew reply", "crew error", "command excerpt"] as const)("an automatic %s", (kind) => {
  it("keeps the original chat row readable without terminal controls at 60 and 110 columns", suiteTimeout, async () => {
    const { pi } = await displayCompletion(kind);
    for (const columns of [60, 110]) {
      const offset = pi.written().length;
      pi.resize({ columns, rows: 30 });
      await vi.waitFor(() => expect(pi.written().slice(offset)).toContain("Verified report"));
      expect(pi.screen()).toMatch(readable);
      expectNoLiveControls(pi.written());
    }
  });

  it("shows readable completion text without terminal controls in Pi's /tree selector", suiteTimeout, async () => {
    const { pi } = await displayCompletion(kind);
    pi.resize(wide);
    const offset = pi.written().length;
    pi.press("/tree");
    pi.press("\r");
    await vi.waitFor(() => expect(pi.written().slice(offset)).toMatch(/\[taskcrew:completion\][^\r\n]* finished/));
    expect(pi.written().slice(offset)).toContain("Session Tree");
    expectNoLiveControls(pi.written().slice(offset));
    expect(pi.screen()).toMatch(/\[taskcrew:completion\]: .*Verified report.*Review.* finished/);
  });

  it("keeps saved text and the default chat renderer safe after reopening without TaskCrew", suiteTimeout, async () => {
    const { pi, home, file } = await displayCompletion(kind);
    await pi.close();
    const model = fauxProvider();
    const runtime = await createAgentSessionRuntime(
      (options) =>
        createOfflineSession(model, {
          ...options,
          extensions: [],
          settingsManager: SettingsManager.inMemory({ quietStartup: true }),
        }),
      { ...home, sessionManager: SessionManager.open(file) },
    );
    const reopened = memoryTerminal(wide);
    const mode = new InteractiveMode(runtime, { terminal: reopened.terminal });
    onTestFinished(() => runtime.dispose().finally(() => mode.stop()));
    await mode.init();

    await vi.waitFor(() => expect(reopened.written()).toContain(" finished"));
    expectNoLiveControls(reopened.written());
    expect(reopened.screen()).toContain("[taskcrew:completion]");
    expect(reopened.screen()).toMatch(readable);
    const events = completionMessages(runtime.session.messages, "Verified report");
    expect(events).toHaveLength(1);
    expect(messageText(events[0]!.content)).not.toMatch(outputControls);
    expect(model.state.callCount).toBe(0);
    const continueChat = vi.fn((_request: TranscriptContext) => fauxAssistantMessage("Continuing after restart."));
    model.setResponses([continueChat]);
    await withPendingWork(async (track) => {
      await track(runtime.session.prompt("Continue without the extension."), () => runtime.session.abort());
      expect(continueChat).toHaveBeenCalledOnce();
      const resumedText = requestText(continueChat.mock.calls[0]![0]);
      expect(resumedText).toContain("Verified report");
      expect(resumedText).toMatch(readable);
      expect(resumedText).not.toMatch(outputControls);
    });
  });
});
