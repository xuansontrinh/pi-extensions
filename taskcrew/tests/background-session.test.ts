import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fauxAssistantMessage, type TranscriptContext } from "@earendil-works/pi-ai";
import { SessionManager, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { COMPLETION_MESSAGE, savedTasks } from "../src/transcript.js";
import {
  backgroundScout,
  completionControls,
  completionMessages,
  crewConversation,
  messageText,
  observeConversation,
  outputControls,
  requestText,
  waitForCompletion,
} from "./support/background-conversation.js";
import {
  completed,
  delegationHome,
  globalAgentsDir,
  holdRuns,
  waitForStartedTasks,
  writeAgent,
} from "./support/delegation.js";
import { openPi, PARENT_REPLY } from "./support/display.js";
import { openTask } from "./support/history-view.js";
import { DAY_MS } from "./support/history.js";
import { scoutHome } from "./support/inspection.js";
import { suiteTimeout } from "./support/ownership.js";
import { patient } from "./support/readiness.js";
import { resultFor, saveChild } from "./support/saved-child.js";
import { expectReceipt, heldCommand, shellHome, shellSession } from "./support/shell-session.js";
import { cancelled, within } from "./support/task-lifecycle.js";
import { withPendingWork, writeFileIn } from "./support/temp-dir.js";

vi.mock("../src/runner.js");

it(
  "keeps a running command through chat, interruption and compaction, and reports it only on its originating branch",
  suiteTimeout,
  async () => {
    const home = await shellHome();
    const manager = SessionManager.inMemory(home.cwd);
    const observed = observeConversation();
    const compact: ExtensionFactory = (pi) => {
      pi.on("session_before_compact", ({ preparation }) => ({
        compaction: {
          summary: "Summary without command output.",
          firstKeptEntryId: preparation.firstKeptEntryId,
          tokensBefore: preparation.tokensBefore,
        },
      }));
    };
    const pi = await shellSession(home, { sessionManager: manager, after: [observed.extension, compact] });
    vi.spyOn(pi.session.settingsManager, "getCompactionKeepRecentTokens").mockReturnValue(32);
    const progress = "owner-branch-progress";
    const final = "owner-branch-completion";
    const work = heldCommand(
      home.cwd,
      "owner",
      `fs.appendFileSync('starts', 'launch\\n'); console.log('${progress}');`,
      `console.log('${final}');`,
    );
    const foreground = heldCommand(home.cwd, "foreground", "console.log('interruptible foreground');");

    await withPendingWork(async (track) => {
      await track(pi.prompt(), () => pi.session.abort());
      const common = manager.getLeafId()!;
      const turn = pi.startCommand(
        track,
        "taskcrew_command",
        { command: work.command, background: true },
        "owner",
        work.release,
      );
      const task = expectReceipt(await pi.result("owner"));
      await turn;
      await vi.waitFor(() => expect(pi.lifecycle.inspect(task)?.output).toContain(progress), patient);
      const readOutput = (id: string) => pi.command("taskcrew_output", { task }, id);
      expect(await readOutput("before-interruption")).toMatchObject({
        isError: false,
        text: expect.stringContaining(progress),
      });

      const interruption = pi.startCommand(
        track,
        "taskcrew_command",
        { command: foreground.command },
        "interrupt",
        foreground.release,
      );
      await vi.waitFor(
        () => expect(pi.lifecycle.inspect(task + 1)?.output).toContain("interruptible foreground"),
        patient,
      );
      await within(pi.session.abort(), "interrupting the foreground chat turn");
      await interruption;
      pi.terminal.write("\x1b[2J\x1b[3J\x1b[H");
      await track(pi.prompt(), () => pi.session.abort());
      await within(pi.session.compact(), "compacting the originating conversation");
      expect(pi.lifecycle.inspect(task)).toMatchObject({ status: "running" });
      const origin = manager.getLeafId()!;

      expect(await pi.session.navigateTree(common)).toMatchObject({ cancelled: false });
      const sibling = await readOutput("sibling-before-completion");
      expect(sibling.isError).toBe(true);
      expect(sibling.text).not.toContain(progress);
      await work.release();
      await expect(
        within(pi.lifecycle.wait(task), "the command finishing while another branch is selected"),
      ).resolves.toMatchObject({ status: "completed" });
      await track(pi.prompt(), () => pi.session.abort());
      const siblingAfter = await readOutput("sibling-after-completion");
      expect(siblingAfter.isError).toBe(true);
      expect(siblingAfter.text).not.toContain(final);
      expect(completionMessages(pi.session.messages, final)).toEqual([]);
      expect(observed.requests.flatMap((request) => completionMessages(request, final))).toEqual([]);
      expect(requestText(pi.requests.at(-1)!)).not.toContain(final);

      expect(await pi.session.navigateTree(origin)).toMatchObject({ cancelled: false });
      const request = await waitForCompletion(observed, final);
      expect(completionMessages(request, final)).toHaveLength(1);
      await within(pi.session.waitForIdle(), "settling the originating branch's completion turn");
      expect(await readOutput("origin-after-compaction")).toMatchObject({
        isError: false,
        text: expect.stringContaining(final),
      });
      expect(requestText(pi.requests.at(-1)!)).toContain(final);
      expect(await readFile(join(home.cwd, "starts"), "utf8")).toBe("launch\n");
    });
  },
);

it(
  "does not route cancelled work to a replacement session but delivers that session's own completion",
  suiteTimeout,
  async () => {
    const { runtime, model, observed, close } = await crewConversation(await scoutHome());
    const oldOutput = "cancelled-original-session-output";
    const newOutput = "replacement-session-crew-reply";
    const runs = holdRuns(() => ({ ...cancelled, partialOutput: oldOutput }));
    await withPendingWork(async (track) => {
      model.setResponses([
        fauxAssistantMessage(backgroundScout("Old outstanding task"), { stopReason: "toolUse" }),
        fauxAssistantMessage(PARENT_REPLY),
      ]);
      await track(runtime.session.prompt("Start old work."), close);
      await waitForStartedTasks(runs, 1);
      expect(await within(runtime.newSession(), "replacing the session")).toMatchObject({ cancelled: false });
      expect(runs[0]!.options.signal?.aborted).toBe(true);
      expect(runtime.session.messages.filter(({ role }) => role === "custom")).toEqual([]);

      model.setResponses([
        fauxAssistantMessage(backgroundScout("New independent task"), { stopReason: "toolUse" }),
        fauxAssistantMessage(PARENT_REPLY),
        fauxAssistantMessage("Respond to the replacement session's own completion."),
      ]);
      const firstNewRequest = observed.requests.length;
      await track(runtime.session.prompt("Start new work."), close);
      await waitForStartedTasks(runs, 2);
      runs[1]!.finish(completed(newOutput));

      await waitForCompletion(observed, newOutput);
      await within(runtime.session.waitForIdle(), "settling the replacement session's own completion");
      const replacementRequests = observed.requests.slice(firstNewRequest);
      expect(replacementRequests).toHaveLength(3);
      expect(replacementRequests.flatMap((request) => completionMessages(request, oldOutput))).toEqual([]);
      expect(completionMessages(runtime.session.messages, newOutput)).toHaveLength(1);
      expect(completionMessages(runtime.session.messages, oldOutput)).toEqual([]);
    });
  },
);

it.each(["disabled", "retained", "expired"] as const)(
  "resumes %s child history without replaying completions or restoring receipt-only work",
  suiteTimeout,
  async (history) => {
    const home = await delegationHome({ history: { enabled: history !== "disabled", retentionDays: 1 } });
    await writeAgent(globalAgentsDir(home), "scout");
    const manager = SessionManager.create(home.cwd, join(home.agentDir, "sessions"));
    const original = await crewConversation(home, manager);
    const runs = holdRuns();
    const marker = "Verified final history reply";
    const reply = `${marker} ${completionControls.join("")} still readable`;
    const privateActivity = "private child tool activity";
    original.model.setResponses([
      fauxAssistantMessage(backgroundScout("Finish the first check"), { stopReason: "toolUse" }),
      fauxAssistantMessage(PARENT_REPLY),
      fauxAssistantMessage("The completed check was received."),
    ]);

    await withPendingWork(async (track) => {
      await track(original.runtime.session.prompt("Start the first check."), original.close);
      await waitForStartedTasks(runs, 1);
      const finished = runs[0]!;
      if (history !== "disabled") {
        await saveChild(
          finished.options,
          resultFor("child-read", "read", { content: [{ type: "text", text: privateActivity }] }),
          fauxAssistantMessage(reply),
        );
      } else {
        expect(finished.options.history).toBeUndefined();
      }
      finished.finish(completed(reply));
      await waitForCompletion(original.observed, marker);
      await within(original.runtime.session.waitForIdle(), "saving the completed response");

      original.model.setResponses([
        fauxAssistantMessage(backgroundScout("Leave the second check unsettled"), { stopReason: "toolUse" }),
        fauxAssistantMessage(PARENT_REPLY),
      ]);
      await track(original.runtime.session.prompt("Start the second check."), original.close);
      await waitForStartedTasks(runs, 2);
      if (history !== "disabled") await saveChild(runs[1]!.options, fauxAssistantMessage("Unverified child text"));
      const file = await writeFileIn(
        home.agentDir,
        "resume-snapshot.jsonl",
        await readFile(manager.getSessionFile()!, "utf8"),
      );
      await original.close();
      const snapshot = SessionManager.open(file);
      const childFile = savedTasks(snapshot).find(({ id }) => id === "1")?.history?.file;
      if (history === "expired") {
        vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 2 * DAY_MS });
      }
      try {
        const resumed = await crewConversation(home, snapshot);
        if (history === "disabled") {
          expect(savedTasks(snapshot)).toEqual([]);
        } else {
          expect(childFile).toBeDefined();
          expect(existsSync(childFile!)).toBe(history === "retained");
          const restored = savedTasks(snapshot);
          expect(restored).toMatchObject([
            { id: "1", status: "completed", output: expect.stringContaining(marker) },
            { id: "2", status: "unknown" },
          ]);
          expect(restored[0]!.output).toContain("still readable");
          expect(restored[0]!.output).not.toMatch(outputControls);
        }
        const { session } = resumed.runtime;
        expect(JSON.stringify(session.messages)).not.toContain(privateActivity);
        expect(JSON.stringify(session.messages)).not.toContain("Unverified child text");
        const receipt = session.messages.filter(({ role }) => role === "toolResult").at(-1);
        expect(receipt).toMatchObject({
          content: [{ type: "text", text: expect.stringMatching(/"background"\s*:\s*true/) }],
        });
        expect(completionMessages(session.messages, marker)).toHaveLength(1);
        expect(resumed.model.state.callCount).toBe(0);
        const respond = vi.fn((_request: TranscriptContext) => fauxAssistantMessage("Continue after restart."));
        resumed.model.setResponses([respond]);
        await track(session.prompt("Continue without restarting old work."), resumed.close);
        expect(resumed.model.state.callCount).toBe(1);
        expect(respond).toHaveBeenCalledOnce();
        const resumedText = requestText(respond.mock.calls[0]![0]);
        expect(resumedText).toContain(marker);
        expect(resumedText).toContain("still readable");
        expect(resumedText).not.toContain(privateActivity);
        expect(resumedText).not.toContain("Unverified child text");
        expect(resumedText).not.toMatch(outputControls);
        expect(completionMessages(session.messages, marker)).toHaveLength(1);
        expect(runs).toHaveLength(2);
        await resumed.close();
      } finally {
        vi.useRealTimers();
      }
    });
  },
);

const unavailableReply = /unavailable|does not tell reliably|could not verif/i;

it.each(["missing", "mismatched", "modified"] as const)(
  "withholds disputed output with %s completion evidence from the live provider and the resumed provider and inspector",
  suiteTimeout,
  async (damage) => {
    const home = await delegationHome({ history: { enabled: true, retentionDays: 1 } });
    await writeAgent(globalAgentsDir(home), "scout");
    const manager = SessionManager.create(home.cwd, join(home.agentDir, "sessions"));
    const intact = "Verified reference reply";
    const disputed = "Disputed diagnostic reply";
    const original = `${disputed} ${completionControls.join("")} from the crew`;
    const replacement = "Another extension withheld the report";
    let evidenceFromOtherCall: unknown;
    let completions = 0;
    const changeCompletion: ExtensionFactory = (pi) => {
      pi.on("message_end", ({ message }) => {
        if (message.role !== "custom" || message.customType !== COMPLETION_MESSAGE) return;
        if (completions++ === 0) return;
        if (damage === "modified") return { message: { ...message, content: replacement } };
        return { message: { ...message, details: damage === "missing" ? undefined : evidenceFromOtherCall } };
      });
    };
    const {
      runtime: { session },
      model,
      close,
    } = await crewConversation(home, manager, [changeCompletion]);
    const runs = holdRuns();
    const liveResponse = vi.fn((_request: TranscriptContext) => fauxAssistantMessage("I received the task update."));
    await withPendingWork(async (track) => {
      for (const [index, reply] of [intact, original].entries()) {
        liveResponse.mockClear();
        model.setResponses([
          fauxAssistantMessage(backgroundScout(`Review report ${index + 1}`), { stopReason: "toolUse" }),
          fauxAssistantMessage(PARENT_REPLY),
          liveResponse,
        ]);
        await track(session.prompt(`Start check ${index + 1}.`), close);
        await waitForStartedTasks(runs, index + 1);
        await saveChild(runs[index]!.options, fauxAssistantMessage(reply));
        runs[index]!.finish(completed(reply));
        await vi.waitFor(() => expect(liveResponse).toHaveBeenCalledOnce(), patient);
        await within(session.waitForIdle(), "settling the automatic reply");
        if (index === 0 && damage === "mismatched") {
          const entry = manager
            .getEntries()
            .find((entry) => entry.type === "custom_message" && entry.customType === COMPLETION_MESSAGE);
          evidenceFromOtherCall = entry?.type === "custom_message" ? entry.details : undefined;
          expect(evidenceFromOtherCall).toBeDefined();
        }
      }
      expect(completions).toBe(2);
      const live = requestText(liveResponse.mock.calls[0]![0]);
      const file = manager.getSessionFile()!;
      await close();

      const resumed = await openPi(home, { sessionManager: SessionManager.open(file) });
      await track(resumed.ask("Continue from the saved session."), resumed.close);
      const resumedText = resumed.contexts[0]!.map(({ content }) => messageText(content)).join("\n");
      await openTask(resumed, 2);
      const inspected = resumed.screen();
      expect(inspected).toMatch(/Task \d+ of \d+ · #2/);
      for (const [surface, text] of [
        ["live provider", live],
        ["resumed provider", resumedText],
        ["inspector", inspected],
      ]) {
        expect(text, surface).not.toContain(disputed);
        expect(text, surface).not.toContain(replacement);
        expect(text, surface).toMatch(unavailableReply);
      }
      expect(live).toContain(intact);
      expect(resumedText).toContain(intact);
      if (damage === "modified") {
        const completedSecond = /#2\b[^\n]*\bcompleted\b|\bcompleted\b[^\n]*#2\b/i;
        expect(live).toMatch(completedSecond);
        expect(resumedText).toMatch(completedSecond);
        expect(inspected).toMatch(/\bcompleted\b/i);
      }
      expect(runs).toHaveLength(2);
      expect(resumed.runs).toEqual([]);
    });
  },
);
