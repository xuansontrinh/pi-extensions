import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import {
  backgroundScout,
  completionMessages,
  crewConversation,
  observeConversation,
  waitForCompletion,
} from "./support/background-conversation.js";
import { completed, holdRuns, waitForStartedTasks } from "./support/delegation.js";
import { gate, PARENT_REPLY } from "./support/display.js";
import { scoutHome } from "./support/inspection.js";
import { suiteTimeout } from "./support/ownership.js";
import { patient } from "./support/readiness.js";
import { shellSession } from "./support/shell-session.js";
import { within } from "./support/task-lifecycle.js";
import { withPendingWork } from "./support/temp-dir.js";

vi.mock("../src/runner.js");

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

it.each([false, true])(
  "keeps a completion deferred by settlement off the sibling branch (reload: %s)",
  suiteTimeout,
  async (reload) => {
    const settling = gate();
    const release = gate();
    let hold = false;
    const delayed: ExtensionFactory = (pi) => {
      pi.on("agent_settled", async () => {
        if (!hold) return;
        hold = false;
        settling.open();
        await release.opened;
      });
    };
    const {
      runtime: { session },
      model,
      observed,
      close,
    } = await crewConversation(await scoutHome(), undefined, [delayed]);
    const marker = "Only on the originating branch";
    const runs = holdRuns();
    const wake = vi.spyOn(session, "sendUserMessage");
    const sent = vi.spyOn(session, "sendCustomMessage");
    model.setResponses([
      fauxAssistantMessage("Ready."),
      fauxAssistantMessage(backgroundScout("Start the check."), { stopReason: "toolUse" }),
      fauxAssistantMessage(PARENT_REPLY),
      fauxAssistantMessage("The completed check is available."),
    ]);
    await withPendingWork(async (track) => {
      await track(session.prompt("Start here."), close);
      const common = session.sessionManager.getLeafId()!;
      hold = true;
      const turn = track(session.prompt("Run the check in the background."), release.open);
      await within(settling.opened, "the paused settlement hook");
      await waitForStartedTasks(runs, 1);
      const origin = session.sessionManager.getLeafId()!;
      runs[0]!.finish(completed(marker));
      await vi.waitFor(() => expect(wake.mock.calls.length + sent.mock.calls.length).toBe(1));

      await session.navigateTree(common);
      if (reload) await session.reload();
      release.open();
      await turn;
      expect(model.state.callCount).toBe(3);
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
  const settling = gate();
  const releaseSettlement = gate();
  const navigating = gate();
  const releaseNavigation = gate();
  const starting = vi.fn();
  const releaseStart = gate();
  let holdSettlement = false;
  let holdNavigation = true;
  const delayed: ExtensionFactory = (pi) => {
    pi.on("agent_settled", async () => {
      if (!holdSettlement) return;
      holdSettlement = false;
      settling.open();
      await releaseSettlement.opened;
    });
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
  const wake = vi.spyOn(session, "sendUserMessage");
  const sent = vi.spyOn(session, "sendCustomMessage");
  const idle = vi.spyOn(session, "waitForIdle");
  await withPendingWork(async (track) => {
    await track(prompt(), close);
    const common = session.sessionManager.getLeafId()!;
    holdSettlement = true;
    const turn = track(prompt(backgroundScout("Check independently.")), () => {
      releaseSettlement.open();
      releaseStart.open();
    });
    await within(settling.opened, "the paused settlement hook");
    const origin = session.sessionManager.getLeafId()!;
    await waitForStartedTasks(runs, 1);
    runs[0]!.finish(completed(marker));
    await vi.waitFor(() => expect(wake.mock.calls.length + sent.mock.calls.length).toBe(1));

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
  const settling = gate();
  const releaseSettlement = gate();
  let hold = false;
  let cancel = true;
  const delayed: ExtensionFactory = (pi) => {
    pi.on("before_agent_start", async ({ messageType }) => {
      if (messageType !== "user" || !hold) return;
      replying.open();
      await releaseReply.opened;
    });
    pi.on("agent_settled", async () => {
      if (!hold) return;
      hold = false;
      settling.open();
      await releaseSettlement.opened;
    });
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
  const wake = vi.spyOn(session, "sendUserMessage");
  const sent = vi.spyOn(session, "sendCustomMessage");
  const idle = vi.spyOn(session, "waitForIdle");
  await withPendingWork(async (track) => {
    await track(prompt(), close);
    const common = session.sessionManager.getLeafId()!;
    await track(prompt(backgroundScout("Check independently.")), close);
    await waitForStartedTasks(runs, 1);
    hold = true;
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
    await vi.waitFor(() => expect(wake.mock.calls.length + sent.mock.calls.length).toBe(2));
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
