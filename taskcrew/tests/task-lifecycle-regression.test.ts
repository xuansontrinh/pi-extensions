import { getEventListeners } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { expect, it, onTestFinished, vi } from "vitest";
import { DEFAULT_CONFIG } from "../src/config.js";
import { createTaskLifecycle } from "../src/lifecycle.js";
import { createScheduler } from "../src/scheduler.js";
import { createSubagentTool, createTaskBoard, type ToolContext } from "../src/tool.js";
import {
  answerRuns,
  completed,
  delegationHome,
  globalAgentsDir,
  holdRuns,
  managedCrewSession,
  toolContext,
  writeAgent,
} from "./support/delegation.js";
import { boardRows, headerOf } from "./support/layout.js";
import { holdTask } from "./support/task-lifecycle.js";
import { withPendingWork } from "./support/temp-dir.js";

vi.mock("../src/runner.js");

it.each([
  { reason: "caller is already interrupted", options: () => ({ signal: AbortSignal.abort() }) },
  { reason: "execution deadline already passed", options: () => ({ deadline: Date.now() - 1 }) },
])("does not run work when the $reason", async ({ options }) => {
  const lifecycle = createTaskLifecycle({ board: createTaskBoard() });
  const run = vi.fn(async () => completed("not started"));
  const { number, response } = lifecycle.start({ kind: "shell", run, ...options() });

  await expect(response).resolves.toMatchObject({ status: "cancelled" });
  expect(run).not.toHaveBeenCalled();
  expect(lifecycle.inspect(number)).not.toHaveProperty("startedAt");
});

it.each(["foreground", "moved", "background"])("counts a %s command timeout as a failure", async (mode) => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const board = createTaskBoard();
  const lifecycle = createTaskLifecycle({ board });
  await withPendingWork(async (track) => {
    const options = { kind: "shell" as const, background: mode === "background", timeoutMs: 600_000 };
    const task = holdTask(track, lifecycle, options);
    const run = await task.execution();
    run.onStart();
    run.onProgress({ output: "partial", tools: [], usage: completed("").usage });
    await vi.advanceTimersByTimeAsync(options.timeoutMs - 1);
    expect(run.signal.aborted).toBe(false);
    if (mode === "moved") expect(lifecycle.move(task.number)).toBe(true);
    if (mode !== "foreground") await expect(task.response).resolves.toMatchObject({ background: true });
    await vi.advanceTimersByTimeAsync(1);
    expect(run.signal.aborted).toBe(true);
    task.release();
    const result = await task.final;
    expect(result).toMatchObject({
      status: "failed",
      error: "Execution timed out after 10m.",
      partialOutput: "partial",
    });
    if (mode === "foreground") await expect(task.response).resolves.toEqual(result);
    expect(headerOf(boardRows(board.list()))).toContain("1 failed");
  });
});

it.each(["progress report", "board subscriber"])("cancels the batch if the initial %s throws", async (source) => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onTestFinished(() => void vi.useRealTimers());
  const board = createTaskBoard();
  const lifecycle = createTaskLifecycle({ board });
  onTestFinished(() => lifecycle.shutdown());
  const caller = new AbortController();
  const run = vi.fn(async () => completed("not started"));
  const onUpdate = vi.fn(() => {
    throw new Error("cannot record task numbers");
  });
  if (source === "board subscriber") {
    board.subscribe(({ id }) => {
      if (id === "2") throw new Error("cannot publish task");
    });
  }
  const work = [1, 2, 3].map(() => ({ kind: "agent" as const, run, deadline: Date.now() + 60_000 }));
  expect(() => lifecycle.startBatch(work, { signal: caller.signal, onUpdate })).toThrow(
    source === "progress report" ? "cannot record task numbers" : "cannot publish task",
  );
  expect(getEventListeners(caller.signal, "abort")).toEqual([]);
  expect(vi.getTimerCount()).toBe(0);
  for (const number of [1, 2, 3]) {
    expect(lifecycle.inspect(number)?.status).toBe("cancelled");
    await expect(lifecycle.wait(number)).resolves.toMatchObject({ status: "cancelled" });
  }
  expect(run).not.toHaveBeenCalled();
  expect(onUpdate).toHaveBeenCalledTimes(source === "progress report" ? 1 : 0);
});

it("cancels a command before launch if recording its start throws", async () => {
  const lifecycle = createTaskLifecycle({ board: createTaskBoard() });
  onTestFinished(() => lifecycle.shutdown());
  const caller = new AbortController();
  const run = vi.fn(async () => completed("not started"));
  expect(() =>
    lifecycle.start({
      kind: "shell",
      background: true,
      acknowledgeOnStart: true,
      signal: caller.signal,
      onQueued() {
        throw new Error("cannot record command start");
      },
      run,
    }),
  ).toThrow("cannot record command start");
  await expect(lifecycle.wait(1)).resolves.toMatchObject({ status: "cancelled" });
  expect(run).not.toHaveBeenCalled();
  expect(getEventListeners(caller.signal, "abort")).toEqual([]);
});

it("reports a thrown execution failure and detaches the caller's abort listener", async () => {
  const lifecycle = createTaskLifecycle({ board: createTaskBoard() });
  const caller = new AbortController();
  const { number, response } = lifecycle.start({
    kind: "agent",
    signal: caller.signal,
    run({ onProgress }) {
      onProgress({ output: "partial reply", tools: [], usage: completed("").usage });
      throw new Error("launch failed");
    },
  });

  const result = await response;
  expect(result).toMatchObject({ status: "failed", error: "launch failed", partialOutput: "partial reply" });
  await expect(lifecycle.wait(number)).resolves.toEqual(result);
  expect(getEventListeners(caller.signal, "abort")).toEqual([]);
});

it.each([true, false])("attributes Node abort errors only to their own task signal (same: %s)", async (same) => {
  const lifecycle = createTaskLifecycle({ board: createTaskBoard() });
  onTestFinished(() => lifecycle.shutdown());
  const { response } = lifecycle.start({
    kind: "agent",
    async run({ signal }) {
      lifecycle.cancel(1);
      await sleep(1, undefined, { signal: same ? signal : AbortSignal.abort() });
      return completed("unexpected");
    },
  });
  await expect(response).resolves.toMatchObject({ status: same ? "cancelled" : "failed" });
});

it("does not move a task from within an earlier listener on its interrupted caller", async () => {
  const lifecycle = createTaskLifecycle({ board: createTaskBoard() });
  const caller = new AbortController();
  const move = vi.fn((number: number) => lifecycle.move(number));
  await withPendingWork(async (track) => {
    caller.signal.addEventListener("abort", () => move(task.number), { once: true });
    const task = holdTask(track, lifecycle, { kind: "agent", signal: caller.signal });
    const { signal, onStart } = await task.execution();
    onStart();
    caller.abort();
    task.release();

    expect(move).toHaveReturnedWith(false);
    expect(signal.aborted).toBe(true);
    await expect(task.response).resolves.toMatchObject({ status: "cancelled" });
  });
});

it("ignores start and progress callbacks that arrive after a queued task settles", async () => {
  const lifecycle = createTaskLifecycle({ board: createTaskBoard() });
  await withPendingWork(async (track) => {
    const task = holdTask(track, lifecycle, { kind: "agent" });
    const { onStart, onProgress } = await task.execution();
    expect(lifecycle.move(task.number)).toBe(false);
    lifecycle.cancel(task.number);
    task.release();
    await task.final;

    onStart();
    onProgress({ output: "late progress", tools: [], usage: completed("").usage });
    expect(lifecycle.inspect(task.number)).toMatchObject({ status: "cancelled", output: "", mode: "foreground" });
  });
});

it("acknowledges the admitted crew member as running and its waiting sibling as queued", async () => {
  const home = await delegationHome({ maxConcurrency: 1 });
  await writeAgent(globalAgentsDir(home), "scout");
  const { tool, ctx } = await managedCrewSession(home);
  const runs = holdRuns();
  const tasks = ["first", "second"].map((task) => ({ agent: "scout", task }));
  const receipt = await tool.execute("batch", { tasks, background: true }, undefined, undefined, ctx);
  expect(runs).toHaveLength(1);
  expect(JSON.parse(receipt.content[0]!.text)).toEqual({
    background: true,
    tasks: [
      { number: 1, status: "running" },
      { number: 2, status: "queued" },
    ],
  });
});

it("continues saved task numbering across lifecycle work and existing foreground delegations", async () => {
  const home = await delegationHome();
  await writeAgent(globalAgentsDir(home), "scout");
  answerRuns(() => completed("crew reply"));
  const board = createTaskBoard();
  board.resumeNumbering(4);
  const lifecycle = createTaskLifecycle({ board });
  const tool = createSubagentTool({
    agentDir: home.agentDir,
    config: { ...DEFAULT_CONFIG, subagentExecution: "foreground" },
    scheduler: createScheduler({ maxConcurrency: DEFAULT_CONFIG.maxConcurrency }),
    board,
  });
  const first = lifecycle.start({ kind: "shell", run: async () => completed("first shell") });
  await first.response;
  const result = await tool.execute(
    "call",
    { agent: "scout", task: "Review the docs" },
    undefined,
    undefined,
    toolContext(home.cwd) as unknown as ToolContext,
  );
  const last = lifecycle.start({ kind: "shell", run: async () => completed("last shell") });
  await last.response;

  expect(result.content).toEqual([{ type: "text", text: "crew reply" }]);
  expect(board.list()).toMatchObject([
    { id: "5", kind: "shell", status: "completed" },
    { id: "6", kind: "agent", status: "completed", mode: "foreground" },
    { id: "7", kind: "shell", status: "completed" },
  ]);
});
