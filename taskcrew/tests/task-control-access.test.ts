import { join } from "node:path";
import { SessionManager, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { holdRuns, nestedCrew, reviewCartTool, waitForStartedTasks } from "./support/delegation.js";
import { scoutHome } from "./support/inspection.js";
import { suiteTimeout } from "./support/ownership.js";
import { modelRequest, shellSession } from "./support/shell-session.js";
import { cancelInput, controlTool, expectCancellationRequested, startCrewTask } from "./support/task-control.js";
import { holdTask, trackWithin, within } from "./support/task-lifecycle.js";
import { withPendingWork } from "./support/temp-dir.js";

vi.mock("../src/runner.js");

it.each(["nested caller", "nested launch"] as const)(
  "refuses control of a live crew member with a %s",
  suiteTimeout,
  async (origin) => {
    const wrapper = "cancel_through_tool";
    const nestedControl: ExtensionFactory = (api) => {
      api.registerTool({
        name: wrapper,
        label: "Cancel through tool",
        description: "Request cancellation through another tool.",
        parameters: { type: "object" },
        async execute(_id, input, _signal, _update, ctx) {
          const { result, isError } = await ctx.executeTool(controlTool, input);
          return { ...result, isError, details: { called: controlTool } };
        },
      });
    };
    const pi = await shellSession(await scoutHome(), { after: [nestedCrew, nestedControl] });
    const runs = holdRuns();
    await withPendingWork(async (track) => {
      const task = await startCrewTask(
        pi,
        track,
        "Review the checkout flow",
        origin === "nested launch" ? reviewCartTool : "subagent",
      );
      await waitForStartedTasks(runs, 1);
      expect((await modelRequest(pi)).tools).toContain(controlTool);
      const result = await pi.command(origin === "nested caller" ? wrapper : controlTool, cancelInput(task), "refused");
      if (origin === "nested caller") expect(result.details).toMatchObject({ called: controlTool });
      expect(result.isError, result.text).toBe(true);
      expect(runs[0]!.options.signal?.aborted).toBe(false);
      expect(pi.lifecycle.inspect(task)?.status).toBe("running");
    });
  },
);

it("does not cancel a live task with no verified owner", suiteTimeout, async () => {
  const pi = await shellSession(await scoutHome());
  await withPendingWork(async (track) => {
    const task = holdTask(track, pi.lifecycle, { kind: "agent" });
    const execution = await task.execution();
    execution.onStart();
    expect(pi.lifecycle.inspect(task.number)?.status).toBe("running");
    expect((await modelRequest(pi)).tools).toContain(controlTool);
    const result = await pi.command(controlTool, cancelInput(task.number), "unverified-control");
    expect(result.isError, result.text).toBe(true);
    expect(execution.signal.aborted).toBe(false);
  });
});

it("refuses cancellation on a sibling branch but allows it back on the launch branch", suiteTimeout, async () => {
  const pi = await shellSession(await scoutHome());
  const runs = holdRuns();
  const { sessionManager } = pi.session;
  await withPendingWork(async (track) => {
    await trackWithin(track, pi.prompt(), "the common branch point", pi.close);
    const common = sessionManager.getLeafId()!;
    const task = await startCrewTask(pi, track, "Review the checkout flow");
    await waitForStartedTasks(runs, 1);
    const origin = sessionManager.getLeafId()!;

    expect(await pi.session.navigateTree(common)).toMatchObject({ cancelled: false });
    const refusal = await pi.command(controlTool, cancelInput(task), "sibling-control");
    expect(refusal.isError, refusal.text).toBe(true);
    expect(runs[0]!.options.signal?.aborted).toBe(false);
    expect(pi.lifecycle.inspect(task)?.status).toBe("running");

    expect(await pi.session.navigateTree(origin)).toMatchObject({ cancelled: false });
    expectCancellationRequested(await pi.command(controlTool, cancelInput(task), "origin-control"), task);
    await expect(within(pi.lifecycle.wait(task), "cancellation on the launch branch")).resolves.toMatchObject({
      status: "cancelled",
    });
  });
});

it("does not let a separate fork control a live task using its copied launch history", suiteTimeout, async () => {
  const home = await scoutHome();
  const manager = SessionManager.create(home.cwd, join(home.agentDir, "sessions"));
  const original = await shellSession(home, { sessionManager: manager });
  const runs = holdRuns();
  await withPendingWork(async (track) => {
    const task = await startCrewTask(original, track, "Review the checkout flow");
    await waitForStartedTasks(runs, 1);
    const forkManager = SessionManager.forkFrom(manager.getSessionFile()!, home.cwd, manager.getSessionDir());
    expect(forkManager.getSessionId()).not.toBe(manager.getSessionId());
    expect(forkManager.getBranch()).toContainEqual(
      expect.objectContaining({
        type: "message",
        message: expect.objectContaining({ role: "toolResult", toolName: "subagent" }),
      }),
    );
    const fork = await shellSession(home, { sessionManager: forkManager });
    expect((await modelRequest(fork)).tools).toContain(controlTool);
    const result = await fork.command(controlTool, cancelInput(task), "fork-control");
    expect(result.isError, result.text).toBe(true);
    expect(runs[0]!.options.signal?.aborted).toBe(false);
    expect(original.lifecycle.inspect(task)?.status).toBe("running");
    expect(runs).toHaveLength(1);
  });
});
