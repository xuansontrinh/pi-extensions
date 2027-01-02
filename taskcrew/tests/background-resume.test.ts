import { setImmediate as nextTurn } from "node:timers/promises";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { completionMessages, messageText, observeConversation } from "./support/background-conversation.js";
import {
  deliverQueuedResult,
  holdParentReply,
  resumeConfirmation,
  resumeProbe,
  waitForDeliveredResult,
} from "./support/background-resume.js";
import { completed, failed, holdRuns, nestedCrew, reviewCartTool, waitForStartedTasks } from "./support/delegation.js";
import { scout } from "./support/display.js";
import { scoutHome } from "./support/inspection.js";
import { suiteTimeout } from "./support/ownership.js";
import { shellSession } from "./support/shell-session.js";
import {
  cancelInput,
  controlTool,
  expectCancellationRequested,
  startCrewBatch,
  startCrewTask,
} from "./support/task-control.js";
import { within } from "./support/task-lifecycle.js";
import { withPendingWork } from "./support/temp-dir.js";

vi.mock("../src/runner.js");

it.each(["call", "batch"] as const)(
  "answers every query synchronously after acknowledging a direct background crew %s",
  suiteTimeout,
  async (kind) => {
    const probe = resumeProbe();
    const pi = await shellSession(await scoutHome(), {
      mode: "rpc",
      eventBus: probe.eventBus,
      after: [probe.observeSettlement],
    });
    const runs = holdRuns();
    await withPendingWork(async (track) => {
      if (kind === "call") await startCrewTask(pi, track, "Review the changes.");
      else await startCrewBatch(pi, track, ["Review the changes.", "Check the tests."]);
      await waitForStartedTasks(runs, kind === "call" ? 1 : 2);

      const sessionId = pi.session.sessionManager.getSessionId();
      expect({ atSettlement: probe.atSettlement, whileIdle: probe.query(sessionId) }).toEqual({
        atSettlement: [resumeConfirmation],
        whileIdle: resumeConfirmation,
      });
    });
  },
);

it.each(["completed", "failed", "cancelled"] as const)(
  "confirms resumption through settlement and while a %s crew result is waiting for delivery",
  suiteTimeout,
  async (status) => {
    const probe = resumeProbe();
    const observed = observeConversation();
    const pi = await shellSession(await scoutHome(), { eventBus: probe.eventBus, after: [observed.extension] });
    const runs = holdRuns();
    const marker = status === "cancelled" ? "cancelled" : "Independent review result";
    await withPendingWork(async (track) => {
      const task = await startCrewTask(pi, track, "Review independently.");
      await waitForStartedTasks(runs, 1);
      const sessionId = pi.session.sessionManager.getSessionId();
      const running = probe.query(sessionId);

      const cancel = fauxToolCall(controlTool, cancelInput(task));
      const parent = await holdParentReply(pi, track, ...(status === "cancelled" ? [cancel] : []));
      const settling = [];
      if (status === "cancelled") {
        expectCancellationRequested(await pi.result(cancel.id), task);
      } else {
        runs[0]!.finish(status === "completed" ? completed(marker) : failed(marker));
        // Interleave with the worker's promise continuations without starving the event loop.
        for (let checkpoint = 0; checkpoint < 32; checkpoint++) {
          await Promise.resolve();
          settling.push(probe.query(sessionId));
        }
        await nextTurn();
      }
      settling.push(probe.query(sessionId));

      const { queued, delivered, completion } = await deliverQueuedResult(pi, parent, observed, marker, probe);
      expect(messageText(completion.content)).toMatch(new RegExp(status, "i"));
      expect({ running, settling, queued, delivered }).toEqual({
        running: resumeConfirmation,
        settling: settling.map(() => resumeConfirmation),
        queued: resumeConfirmation,
        delivered: [],
      });
    });
  },
);

it("stays silent for another session and for a branch without the crew task's origin", suiteTimeout, async () => {
  const probe = resumeProbe();
  const home = await scoutHome();
  const manager = SessionManager.inMemory(home.cwd);
  const pi = await shellSession(home, { mode: "rpc", sessionManager: manager, eventBus: probe.eventBus });
  const runs = holdRuns();
  await withPendingWork(async (track) => {
    await track(pi.prompt(), pi.close);
    const common = manager.getLeafId()!;
    await startCrewTask(pi, track, "Review on the originating branch.");
    await waitForStartedTasks(runs, 1);
    const otherSession = SessionManager.inMemory(home.cwd).getSessionId();
    expect(probe.query(otherSession)).toEqual([]);

    expect(await pi.session.navigateTree(common)).toMatchObject({ cancelled: false });
    await track(pi.prompt(), pi.close);
    expect(runs[0]!.finished).toBe(false);
    expect(probe.query(manager.getSessionId())).toEqual([]);
  });
});

it.each(["foreground", "nested background"] as const)(
  "stays silent while a %s crew call has no independent delivery",
  suiteTimeout,
  async (mode) => {
    const probe = resumeProbe();
    const home = await scoutHome(mode === "foreground" ? { subagentExecution: "foreground" } : undefined);
    const pi = await shellSession(home, { mode: "rpc", eventBus: probe.eventBus, after: [nestedCrew] });
    const runs = holdRuns();
    await withPendingWork(async (track) => {
      if (mode === "foreground") {
        track(pi.prompt(fauxToolCall("subagent", scout("Review before replying."))), pi.close);
      } else {
        await startCrewTask(pi, track, "Review privately.", reviewCartTool);
      }
      await waitForStartedTasks(runs, 1);
      expect(probe.query(pi.session.sessionManager.getSessionId())).toEqual([]);
    });
  },
);

it("confirms once per query until both crew results are delivered", suiteTimeout, async () => {
  const probe = resumeProbe();
  const observed = observeConversation();
  const pi = await shellSession(await scoutHome(), {
    mode: "rpc",
    eventBus: probe.eventBus,
    after: [observed.extension],
  });
  const runs = holdRuns();
  const first = "Review findings";
  const second = "Test findings";
  await withPendingWork(async (track) => {
    await startCrewTask(pi, track, "Review the changes.");
    await startCrewTask(pi, track, "Check the tests.");
    await waitForStartedTasks(runs, 2);
    const sessionId = pi.session.sessionManager.getSessionId();
    const duringReplies: ReturnType<typeof probe.query>[] = [];
    const receiveResult = () => {
      duringReplies.push(probe.query(sessionId));
      return fauxAssistantMessage("Received the crew result.");
    };
    pi.model.appendResponses([receiveResult, receiveResult]);
    const beforeFirstDelivery = probe.query(sessionId);

    runs[0]!.finish(completed(first));
    await waitForDeliveredResult(pi, observed, first);
    expect(runs[1]!.finished).toBe(false);
    expect(completionMessages(pi.session.messages, second)).toEqual([]);
    const afterFirstDelivery = probe.query(sessionId);

    runs[1]!.finish(completed(second));
    await waitForDeliveredResult(pi, observed, second);
    expect({
      beforeFirstDelivery,
      duringReplies,
      afterFirstDelivery,
      afterSecondDelivery: probe.query(sessionId),
    }).toEqual({
      beforeFirstDelivery: resumeConfirmation,
      duringReplies: [resumeConfirmation, []],
      afterFirstDelivery: resumeConfirmation,
      afterSecondDelivery: [],
    });
  });
});

it.each(["reload", "shutdown", "session disposal"] as const)(
  "stays silent for an outstanding crew call after %s",
  suiteTimeout,
  async (ending) => {
    const probe = resumeProbe();
    const pi = await shellSession(await scoutHome(), { mode: "rpc", eventBus: probe.eventBus });
    const runs = holdRuns();
    await withPendingWork(async (track) => {
      await startCrewTask(pi, track, "Review independently.");
      await waitForStartedTasks(runs, 1);
      const sessionId = pi.session.sessionManager.getSessionId();

      if (ending === "reload") await within(pi.session.reload(), "reloading the live session");
      else if (ending === "shutdown") await within(pi.close(), "shutting down the runtime");
      else pi.session.dispose();

      expect(probe.query(sessionId)).toEqual([]);
    });
  },
);
