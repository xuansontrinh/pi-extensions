import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { holdRuns, nestedCrew, reviewCartTool, waitForStartedTasks } from "./support/delegation.js";
import { scoutHome } from "./support/inspection.js";
import { suiteTimeout } from "./support/ownership.js";
import { modelRequest, shellSession } from "./support/shell-session.js";
import {
  cancelInput,
  controlTool,
  expectCancellationRequested,
  forkWithCrewLaunch,
  nestedControl,
  nestedControlName,
  startCrewTask,
} from "./support/task-control.js";
import { holdTask, trackWithin, within } from "./support/task-lifecycle.js";
import { withPendingWork } from "./support/temp-dir.js";

vi.mock("../src/runner.js");

it.each(["nested caller", "nested launch"] as const)(
  "refuses control of a live crew member with a %s",
  suiteTimeout,
  async (origin) => {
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
      const tool = origin === "nested caller" ? nestedControlName : controlTool;
      const result = await pi.command(tool, cancelInput(task), "refused");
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

it.each(["an independent lifecycle", "the original live lifecycle"] as const)(
  "refuses cancellation from a fork with copied launch history using %s",
  suiteTimeout,
  async (lifecycle) => {
    const home = await scoutHome();
    const manager = SessionManager.create(home.cwd, join(home.agentDir, "sessions"));
    const original = await shellSession(home, { sessionManager: manager });
    const runs = holdRuns();
    await withPendingWork(async (track) => {
      const task = await startCrewTask(original, track, "Review the checkout flow");
      await waitForStartedTasks(runs, 1);
      const forkManager = forkWithCrewLaunch(manager);
      const originalFile = manager.getSessionFile()!;
      const fork =
        lifecycle === "an independent lifecycle" ? await shellSession(home, { sessionManager: forkManager }) : original;
      try {
        if (fork === original) {
          // Switching just the manager's file keeps the task live, unlike switching Pi sessions.
          manager.setSessionFile(forkManager.getSessionFile()!);
          expect(manager.getSessionId()).toBe(forkManager.getSessionId());
          expect(manager.getBranch()).toEqual(forkManager.getBranch());
        }
        expect((await modelRequest(fork)).tools).toContain(controlTool);
        const result = await fork.command(controlTool, cancelInput(task), "fork-control");
        expect(result.isError, result.text).toBe(true);
        expect(runs[0]!.options.signal?.aborted).toBe(false);
        expect(original.lifecycle.inspect(task)?.status).toBe("running");
        expect(runs).toHaveLength(1);
      } finally {
        if (fork === original) manager.setSessionFile(originalFile);
      }
      if (fork === original) {
        expectCancellationRequested(await original.command(controlTool, cancelInput(task), "original-control"), task);
      }
    });
  },
);
