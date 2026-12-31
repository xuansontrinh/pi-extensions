import { contentText, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { AgentSession, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import {
  backgroundScout,
  completionMessages,
  crewConversation,
  observeConversation,
  waitForCompletion,
} from "./support/background-conversation.js";
import { completed, globalAgentsDir, holdRuns, waitForStartedTasks, writeAgent } from "./support/delegation.js";
import { gate, PARENT_REPLY, scout } from "./support/display.js";
import { scoutHome } from "./support/inspection.js";
import { suiteTimeout } from "./support/ownership.js";
import { patient } from "./support/readiness.js";
import { expectReceipt, shellHome, shellSession } from "./support/shell-session.js";
import { within } from "./support/task-lifecycle.js";
import { withPendingWork } from "./support/temp-dir.js";

vi.mock("../src/runner.js");

it("leaves successful nested background crew and command results to the calling tool", suiteTimeout, async () => {
  const home = await shellHome();
  await writeAgent(globalAgentsDir(home), "scout");
  const receipts: { text: string; isError: boolean }[] = [];
  const wrapper: ExtensionFactory = (api) =>
    api.registerTool({
      name: "private_checks",
      label: "Checks",
      description: "Run private checks",
      parameters: { type: "object" },
      async execute(_id, _input, _signal, _update, ctx) {
        for (const [name, args] of [
          ["subagent", scout("Check privately.")],
          ["taskcrew_command", { command: "printf 'private-%s' command" }],
        ] as const) {
          const { result, isError } = await ctx.executeTool(name, { ...args, background: true });
          receipts.push({ text: contentText(result.content), isError });
        }
        return { content: [{ type: "text", text: "Checks accepted." }], details: {} };
      },
    });
  const observed = observeConversation();
  const pi = await shellSession(home, { after: [wrapper, observed.extension] });
  const runs = holdRuns();
  await withPendingWork(async (track) => {
    await track(pi.prompt(fauxToolCall("private_checks", {})), pi.close);
    expect(receipts).toHaveLength(2);
    const [crew, command] = receipts.map((receipt) => expectReceipt(receipt));
    await waitForStartedTasks(runs, 1);
    runs[0]!.finish(completed("private-crew"));
    for (const [number, output] of [
      [crew!, "private-crew"],
      [command!, "private-command"],
    ] as const) {
      await expect(within(pi.lifecycle.wait(number), "the nested task's result")).resolves.toMatchObject({
        status: "completed",
        output,
      });
    }
    await track(pi.prompt(backgroundScout("Report publicly.")), pi.close);
    await waitForStartedTasks(runs, 2);
    pi.model.appendResponses([fauxAssistantMessage("Received.")]);
    runs[1]!.finish(completed("public result"));
    await waitForCompletion(observed, "public result");
    await within(pi.session.waitForIdle(), "settling the direct notification");
    expect(pi.model.state.callCount).toBe(5);
    expect(pi.session.messages.filter(({ role }) => role === "custom")).toHaveLength(1);
    expect(JSON.stringify(observed.requests)).not.toMatch(
      /private-crew|private-command|Command #2 completed|Crew task #1 completed/,
    );
  });
});

it.each([false, true])("keeps the waiting line out of history (busy: %s)", suiteTimeout, async (busy) => {
  const observed = observeConversation();
  const pi = await shellSession(await scoutHome(), { after: [observed.extension] });
  const runs = holdRuns();
  const notice = "↳ Background results · waiting for Pi to finish this turn";
  const marker = "Independent findings";
  const release = gate();
  await withPendingWork(async (track) => {
    await track(pi.prompt(backgroundScout("Check independently.")), pi.close);
    await waitForStartedTasks(runs, 1);
    if (busy) {
      pi.model.setResponses([
        async () => {
          await release.opened;
          return fauxAssistantMessage("Unrelated reply.");
        },
      ]);
      track(pi.session.prompt("Answer a question."), release.open);
      await vi.waitFor(() => expect(pi.model.state.callCount).toBe(3), patient);
    }
    pi.model.appendResponses([fauxAssistantMessage("Received.")]);
    runs[0]!.finish(completed(marker));
    if (busy) {
      await vi.waitFor(() => expect(pi.screen()).toContain(notice), patient);
      expect(pi.session.isStreaming).toBe(true);
      expect(pi.model.state.callCount).toBe(3);
      expect(completionMessages(pi.session.messages, marker)).toEqual([]);
      release.open();
    }
    await waitForCompletion(observed, marker);
    await within(pi.session.waitForIdle(), "settling the notification turn");
    await vi.waitFor(() => expect(pi.screen()).toContain("Received."), patient);
    expect(pi.history()).not.toContain(notice);
    if (!busy) expect(pi.written()).not.toContain(notice);
    expect(JSON.stringify(pi.session.sessionManager.getEntries())).not.toContain(notice);
    expect(completionMessages(pi.session.messages, marker)).toHaveLength(1);
    expect(pi.model.state.callCount).toBe(busy ? 4 : 3);
  });
});

it.each([
  { order: "before", attempts: 2 },
  { order: "after", attempts: 1 },
] as const)(
  "delivers a queued completion after a tree guard loaded $order TaskCrew cancels $attempts navigation attempts",
  suiteTimeout,
  async ({ order, attempts }) => {
    const guards = Array.from({ length: attempts }, () => ({ navigating: gate(), release: gate() }));
    let next = 0;
    const guard: ExtensionFactory = (pi) => {
      pi.on("session_before_tree", async () => {
        const { navigating, release } = guards[next++]!;
        navigating.open();
        await release.opened;
        return { cancel: true };
      });
    };
    const observed = observeConversation();
    const { session, prompt, close } = await shellSession(await scoutHome(), {
      before: order === "before" ? [guard] : [],
      after: order === "after" ? [guard, observed.extension] : [observed.extension],
    });
    const runs = holdRuns();
    const marker = "Completion on the unchanged branch";
    const sent = vi.spyOn(session, "sendCustomMessage");

    await withPendingWork(async (track) => {
      await track(prompt(), close);
      const target = session.sessionManager.getLeafId()!;
      await track(prompt(backgroundScout("Check independently.")), close);
      await waitForStartedTasks(runs, 1);
      const origin = session.sessionManager.getLeafId()!;
      const idle = vi.spyOn(session, "waitForIdle");
      for (const [index, { navigating, release }] of guards.entries()) {
        const navigation = track(session.navigateTree(target), release.open);
        await within(navigating.opened, "the paused tree guard");
        if (index === 0) runs[0]!.finish(completed(marker));
        await vi.waitFor(() => expect(idle).toHaveBeenCalledTimes(index + 1));
        expect(sent).not.toHaveBeenCalled();

        release.open();
        expect(await navigation).toMatchObject({ cancelled: true });
        expect(session.sessionManager.getLeafId()).toBe(origin);
      }
      const request = await waitForCompletion(observed, marker);
      expect(completionMessages(request, marker)).toHaveLength(1);
      expect(request.filter(({ role }) => role === "user")).toHaveLength(2);
      await within(session.waitForIdle(), "settling the completion turn");
      expect(sent).toHaveBeenCalledOnce();
      expect(completionMessages(session.messages, marker)).toHaveLength(1);
    });
  },
);

function settlementGate() {
  const settling = gate();
  const releaseSettlement = gate();
  const pause = {
    armed: false,
    async handler() {
      if (!pause.armed) return;
      pause.armed = false;
      settling.open();
      await releaseSettlement.opened;
    },
  };
  return { pause, settling, releaseSettlement };
}

function observeDispatch(session: AgentSession) {
  const wake = vi.spyOn(session, "sendUserMessage");
  const sent = vi.spyOn(session, "sendCustomMessage");
  const waitForDispatches = (count: number) =>
    vi.waitFor(() => expect(wake.mock.calls.length + sent.mock.calls.length).toBe(count), patient);
  return { sent, waitForDispatches };
}

it.each([false, true])(
  "keeps a completion deferred by settlement off the sibling branch (reload: %s)",
  suiteTimeout,
  async (reload) => {
    const { pause, settling, releaseSettlement: release } = settlementGate();
    let loaded = false;
    const delayed: ExtensionFactory = (pi) => {
      if (loaded) pi.registerCommand("taskcrew", { handler: async () => {} });
      loaded = true;
      pi.on("agent_settled", pause.handler);
    };
    const {
      runtime: { session },
      model,
      observed,
      close,
    } = await crewConversation(await scoutHome(), undefined, [delayed]);
    const marker = "Only on the originating branch";
    const runs = holdRuns();
    const { waitForDispatches } = observeDispatch(session);
    model.setResponses([
      fauxAssistantMessage("Ready."),
      fauxAssistantMessage(backgroundScout("Start the check."), { stopReason: "toolUse" }),
      fauxAssistantMessage(PARENT_REPLY),
      fauxAssistantMessage("The completed check is available."),
    ]);
    await withPendingWork(async (track) => {
      await track(session.prompt("Start here."), close);
      const common = session.sessionManager.getLeafId()!;
      pause.armed = true;
      const turn = track(session.prompt("Run the check in the background."), release.open);
      await within(settling.opened, "the paused settlement hook");
      await waitForStartedTasks(runs, 1);
      const origin = session.sessionManager.getLeafId()!;
      runs[0]!.finish(completed(marker));
      await waitForDispatches(1);

      await session.navigateTree(common);
      if (reload) await session.reload();
      release.open();
      await turn;
      expect(model.state.callCount).toBe(3);
      expect(JSON.stringify(session.messages)).not.toContain("--internal-completion-wake");
      expect(completionMessages(session.messages, marker)).toEqual([]);
      expect(session.sessionManager.getBranch()).not.toContainEqual(
        expect.objectContaining({ type: "custom_message" }),
      );

      await session.navigateTree(origin);
      if (reload) {
        await track(session.prompt("Continue after reload."), close);
        expect(completionMessages(observed.requests.at(-1)!, marker)).toEqual([]);
      } else {
        const request = await waitForCompletion(observed, marker);
        expect(completionMessages(request, marker)).toHaveLength(1);
        await within(session.waitForIdle(), "settling the completion turn");
      }
    });
  },
);

it("waits for in-progress navigation before handing an automated result to Pi", suiteTimeout, async () => {
  const { pause, settling, releaseSettlement } = settlementGate();
  const navigating = gate();
  const releaseNavigation = gate();
  const starting = vi.fn();
  const releaseStart = gate();
  let holdNavigation = true;
  const delayed: ExtensionFactory = (pi) => {
    pi.on("agent_settled", pause.handler);
    pi.on("session_before_tree", async () => {
      if (!holdNavigation) return;
      holdNavigation = false;
      navigating.open();
      await releaseNavigation.opened;
    });
    pi.on("before_agent_start", async ({ messageType }) => {
      if (messageType !== "custom") return;
      starting();
      await releaseStart.opened;
    });
  };
  const observed = observeConversation();
  const { session, prompt, close } = await shellSession(await scoutHome(), { after: [delayed, observed.extension] });
  const runs = holdRuns();
  const marker = "Completion withheld during navigation";
  const { waitForDispatches } = observeDispatch(session);
  const idle = vi.spyOn(session, "waitForIdle");
  await withPendingWork(async (track) => {
    await track(prompt(), close);
    const common = session.sessionManager.getLeafId()!;
    pause.armed = true;
    const turn = track(prompt(backgroundScout("Check independently.")), () => {
      releaseSettlement.open();
      releaseStart.open();
    });
    await within(settling.opened, "the paused settlement hook");
    const origin = session.sessionManager.getLeafId()!;
    await waitForStartedTasks(runs, 1);
    runs[0]!.finish(completed(marker));
    await waitForDispatches(1);

    const navigation = track(session.navigateTree(common), releaseNavigation.open);
    await within(navigating.opened, "the paused tree guard");
    releaseSettlement.open();
    await vi.waitFor(() => expect(idle.mock.calls.length + starting.mock.calls.length).toBeGreaterThan(0));
    releaseNavigation.open();
    await navigation;
    releaseStart.open();
    await turn;
    await within(session.waitForIdle(), "settling on the sibling branch");
    expect(starting).not.toHaveBeenCalled();
    expect(completionMessages(session.messages, marker)).toEqual([]);

    await session.navigateTree(origin);
    const request = await waitForCompletion(observed, marker);
    expect(completionMessages(request, marker)).toHaveLength(1);
    await within(session.waitForIdle(), "settling on the originating branch");
  });
});

it("does not queue a payload when navigation resolves the idle wait during settlement", suiteTimeout, async () => {
  const replying = gate();
  const releaseReply = gate();
  const { pause, settling, releaseSettlement } = settlementGate();
  let cancel = true;
  const delayed: ExtensionFactory = (pi) => {
    pi.on("before_agent_start", async ({ messageType }) => {
      if (messageType !== "user" || !pause.armed) return;
      replying.open();
      await releaseReply.opened;
    });
    pi.on("agent_settled", pause.handler);
    pi.on("session_before_tree", () => {
      if (!cancel) return;
      cancel = false;
      return { cancel: true };
    });
  };
  const observed = observeConversation();
  const { session, prompt, close } = await shellSession(await scoutHome(), { after: [delayed, observed.extension] });
  const runs = holdRuns();
  const marker = "Completion held until settlement ends";
  const { sent, waitForDispatches } = observeDispatch(session);
  const idle = vi.spyOn(session, "waitForIdle");
  await withPendingWork(async (track) => {
    await track(prompt(), close);
    const common = session.sessionManager.getLeafId()!;
    await track(prompt(backgroundScout("Check independently.")), close);
    await waitForStartedTasks(runs, 1);
    pause.armed = true;
    const turn = track(prompt(), () => {
      releaseReply.open();
      releaseSettlement.open();
    });
    await within(replying.opened, "the paused reply");
    runs[0]!.finish(completed(marker));
    await vi.waitFor(() => expect(idle).toHaveBeenCalledOnce(), patient);
    releaseReply.open();
    await within(settling.opened, "the paused settlement hook");
    const origin = session.sessionManager.getLeafId()!;

    expect(await session.navigateTree(common)).toMatchObject({ cancelled: true });
    await waitForDispatches(2);
    expect(await session.navigateTree(common)).toMatchObject({ cancelled: false });
    releaseSettlement.open();
    await turn;
    await within(session.waitForIdle(), "settling on the sibling branch");
    expect(sent).not.toHaveBeenCalled();
    expect(completionMessages(session.messages, marker)).toEqual([]);

    await session.navigateTree(origin);
    const request = await waitForCompletion(observed, marker);
    expect(completionMessages(request, marker)).toHaveLength(1);
    await within(session.waitForIdle(), "settling on the originating branch");
  });
});
