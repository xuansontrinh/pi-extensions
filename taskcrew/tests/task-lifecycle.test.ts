import { getEventListeners } from "node:events";
import { setImmediate as nextTurn } from "node:timers/promises";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { expect, it, onTestFinished, vi } from "vitest";
import { createTaskLifecycle } from "../src/lifecycle.js";
import { taskOrigin } from "../src/task-origin.js";
import { createTaskBoard } from "../src/tool.js";
import { emptyUsage } from "../src/types.js";
import { completed, failed } from "./support/delegation.js";
import { cancelled, holdTask, trackWithin, type CreateLifecycle } from "./support/task-lifecycle.js";
import { withPendingWork } from "./support/temp-dir.js";

const createLifecycle: CreateLifecycle = createTaskLifecycle;

it("numbers shell commands and crew members on one board without tying status to conversation mode", async () => {
  const board = createTaskBoard();
  const lifecycle = createLifecycle({ board });

  await withPendingWork(async (track) => {
    const agent = holdTask(track, lifecycle, { kind: "agent" });
    const shell = holdTask(track, lifecycle, { kind: "shell", background: true });
    const [agentRun, shellRun] = await Promise.all([agent.execution(), shell.execution()]);
    expect([agent.number, shell.number]).toEqual([1, 2]);

    const agentRow = { id: "1", kind: "agent", mode: "foreground" };
    const shellRow = { id: "2", kind: "shell", mode: "background" };
    const expectBoard = (agentStatus: string, shellStatus: string) => {
      const rows = [
        { ...agentRow, status: agentStatus },
        { ...shellRow, status: shellStatus },
      ];
      expect(board.list()).toMatchObject(rows);
      expect(lifecycle.inspect(agent.number)).toMatchObject(rows[0]!);
      expect(lifecycle.inspect(shell.number)).toMatchObject(rows[1]!);
    };

    expectBoard("queued", "queued");
    expect(await shell.response).toMatchObject({ background: true, tasks: [{ number: 2, status: "queued" }] });

    shellRun.onStart();
    expectBoard("queued", "running");
    agentRun.onStart();
    expectBoard("running", "running");

    shell.finish(failed("command failed"));
    agent.finish(completed("crew reply"));
    expect(await shell.final).toMatchObject({ status: "failed", error: "command failed" });
    expect(await agent.response).toMatchObject({ status: "completed", output: "crew reply" });
    expect(await agent.final).toEqual(await agent.response);
    expectBoard("completed", "failed");
  });
});

it.each(["agent", "shell"] as const)(
  "releases the caller of a moved %s before settlement and preserves the same run and progress",
  async (kind) => {
    const board = createTaskBoard();
    const lifecycle = createLifecycle({ board });
    await withPendingWork(async (track) => {
      const task = holdTask(track, lifecycle, { kind });
      const { signal, onStart, onProgress } = await task.execution();
      onStart();
      const before = { output: "first line", usage: emptyUsage, tools: [], toolCount: 1 };
      onProgress(before);
      const identity = { id: String(task.number), kind, status: "running" };
      expect(lifecycle.inspect(task.number)).toMatchObject({ ...identity, mode: "foreground", ...before });
      const response = vi.fn();
      const settled = vi.fn();
      track(task.response.then(response), task.release);
      track(task.final.then(settled), task.release);
      await nextTurn();
      expect(response).not.toHaveBeenCalled();

      expect(lifecycle.move(task.number)).toBe(true);
      expect(await task.response).toMatchObject({
        background: true,
        tasks: [{ number: task.number, status: "running" }],
      });
      const moved = { ...identity, mode: "background" };
      expect(board.list()).toMatchObject([{ ...moved, ...before }]);
      expect(signal.aborted).toBe(false);
      expect(settled).not.toHaveBeenCalled();

      const after = { ...before, output: "first line\nsecond line", toolCount: 2 };
      onProgress(after);
      expect(lifecycle.inspect(task.number)).toMatchObject({ ...moved, ...after });
      task.finish(completed(after.output));
      expect(await task.final).toMatchObject({ status: "completed", output: after.output });
      expect(board.list()).toMatchObject([{ ...moved, status: "completed", output: after.output }]);
      expect(task.run).toHaveBeenCalledOnce();
    });
  },
);

it.each(["agent", "shell"] as const)("stops a moved %s at its original execution deadline", async (kind) => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const lifecycle = createLifecycle({ board: createTaskBoard() });

  await withPendingWork(async (track) => {
    const deadline = Date.now() + 1_000;
    const task = holdTask(track, lifecycle, { kind, deadline });
    const { signal, onStart } = await task.execution();
    onStart();
    await vi.advanceTimersByTimeAsync(deadline - Date.now() - 300);
    expect(lifecycle.move(task.number)).toBe(true);
    await expect(task.response).resolves.toMatchObject({ background: true });

    await vi.advanceTimersByTimeAsync(299);
    expect(signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(signal.aborted).toBe(true);
    task.finish(cancelled);
    await task.final;
  });
});

it("does not cancel an owned task after execution ends but before its result settles", async () => {
  const lifecycle = createTaskLifecycle({ board: createTaskBoard() });
  const session = SessionManager.inMemory();
  session.appendCustomEntry("launch", {});
  await withPendingWork(async (track) => {
    const task = holdTask(track, lifecycle, { kind: "agent", onQueued: () => taskOrigin(session)! });
    const { signal, onStart, onExecutionEnd } = await task.execution();
    onStart();
    onExecutionEnd();

    expect(lifecycle.cancelOwned(task.number, session)).toBe("finished");
    expect(signal.aborted).toBe(false);
    const result = completed("Finished before cancellation.");
    task.finish(result);
    await expect(task.final).resolves.toEqual(result);
  });
});

it.each([
  { when: "moves race completion", alreadySettled: false, alreadyCancelling: false, finish: "completed" },
  {
    when: "moves and cancellation follow completion",
    alreadySettled: true,
    alreadyCancelling: false,
    finish: "completed",
  },
  { when: "moves race cancellation", alreadySettled: false, alreadyCancelling: false, finish: "cancelled" },
  {
    when: "moves arrive during cancellation cleanup",
    alreadySettled: false,
    alreadyCancelling: true,
    finish: "cancelled",
  },
] as const)("settles once when $when", async ({ alreadySettled, alreadyCancelling, finish }) => {
  const board = createTaskBoard();
  const lifecycle = createLifecycle({ board });
  const caller = new AbortController();
  const listenersBefore = getEventListeners(caller.signal, "abort");
  const terminal = vi.fn();
  const unsubscribe = board.subscribe(({ id, status }) => {
    if (status !== "queued" && status !== "running") terminal(id, status);
  });
  onTestFinished(unsubscribe);

  await withPendingWork(async (track) => {
    const task = holdTask(track, lifecycle, { kind: "agent", signal: caller.signal });
    const { signal, onStart, onProgress } = await task.execution();
    onStart();
    onProgress({ output: "partial reply", tools: [], usage: emptyUsage });
    const result = finish === "completed" ? completed("full reply") : { ...cancelled, partialOutput: "partial reply" };
    const controls: Promise<unknown>[] = [];
    const request = (action: "move" | "cancel") => {
      for (let attempt = 0; attempt < 2; attempt++) {
        controls.push(trackWithin(track, Promise.resolve(lifecycle[action](task.number)), action, task.release));
      }
    };

    if (alreadySettled) {
      task.finish(result);
      await task.final;
    } else if (alreadyCancelling) {
      request("cancel");
      await vi.waitFor(() => expect(signal.aborted).toBe(true));
    }
    request("move");
    if (!alreadyCancelling && (finish === "cancelled" || alreadySettled)) request("cancel");
    if (finish === "cancelled") await vi.waitFor(() => expect(signal.aborted).toBe(true));
    if (!alreadySettled) task.finish(result);

    const response = await task.response;
    const backgrounded = "background" in response;
    if (backgrounded) {
      expect(alreadySettled || alreadyCancelling).toBe(false);
      expect(response).toMatchObject({ background: true, tasks: [{ number: task.number, status: "running" }] });
    } else {
      expect(response).toEqual(await task.final);
    }
    expect(await task.final).toMatchObject(result);
    await Promise.all(controls);
    expect(
      await trackWithin(track, lifecycle.wait(task.number), "a second wait for the final result", task.release),
    ).toEqual(await task.final);
    expect(lifecycle.inspect(task.number)).toMatchObject({
      status: finish,
      mode: backgrounded ? "background" : "foreground",
    });
    expect(terminal.mock.calls).toEqual([[String(task.number), finish]]);
    expect(task.run).toHaveBeenCalledOnce();
    expect(getEventListeners(caller.signal, "abort")).toEqual(listenersBefore);
  });
});
