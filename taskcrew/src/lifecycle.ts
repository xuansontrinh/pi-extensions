import { addAbortListener } from "node:events";
import { BUDGET_MS, errorCode } from "./process-ownership.js";
import { formatTimeout, MAX_VIEW_CHARS, waitingForSlot, type TaskView } from "./renderer.js";
import type { RunResult, Steer } from "./runner.js";
import type { createTaskBoard } from "./tool.js";
import { onTaskOrigin, type TaskOrigin } from "./task-origin.js";
import { emptyUsage, type Progress } from "./types.js";
import { FINAL_STATUSES, withholdReply } from "./verification.js";

type TaskBoard = ReturnType<typeof createTaskBoard>;
type ManagedView = TaskView & Required<Pick<TaskView, "kind" | "mode">>;

export interface TaskExecution {
  signal: AbortSignal;
  onPrepare?(): void;
  onStart(): void;
  onDispatch?(): void;
  onExecutionEnd(): void;
  onSteeringReady?(steer: Steer): void;
  onProgress(progress: Progress): void;
  onHistory(history: NonNullable<TaskView["history"]>): void;
}

interface Work {
  kind: ManagedView["kind"];
  identity?: Pick<TaskView, "agent" | "task" | "title" | "model" | "thinkingLevel" | "cwd">;
  run: ((execution: TaskExecution) => Promise<RunResult>) | RunResult;
  deadline?: number;
  timeoutMs?: number;
  moveAfterMs?: number;
  commandOutput?: RunResult["commandOutput"];
}

interface Caller {
  signal?: AbortSignal;
  background?: boolean;
  acknowledgeOnStart?: boolean;
  withholdReplies?: boolean;
  recordLaunch?(numbers: number[], background: boolean): TaskOrigin | void;
  onUpdate?(views: TaskView[]): void;
}

interface Acknowledgement {
  background: true;
  tasks: { number: number; status: TaskView["status"] }[];
}

interface ActiveTask {
  final: Promise<RunResult>;
  move(): boolean;
  activeBatch(): number[];
  moveTargets(): number[];
  cancel(reason?: unknown): void;
  requestCancellation(): "requested" | "pending" | "finished";
  steer: Steer;
}

function atDeadline(deadline: number, run: () => void): () => void {
  let timer: NodeJS.Timeout | undefined;
  const check = () => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) run();
    else timer = setTimeout(check, Math.min(remaining, 2 ** 31 - 1));
  };
  check();
  return () => clearTimeout(timer);
}

export function createTaskLifecycle({
  board,
  cleanupTimeoutMs = BUDGET_MS,
}: {
  board: TaskBoard;
  cleanupTimeoutMs?: number;
}) {
  const active = new Map<number, ActiveTask>();
  const results = new Map<number, RunResult>();
  const owners = new Map<number, TaskOrigin>();
  const unsubscribe = board.subscribe((_view, removed) => {
    for (const id of removed) {
      results.delete(Number(id));
      owners.delete(Number(id));
    }
  });
  let closing = false;

  function ownsTask(number: number, session: Parameters<typeof onTaskOrigin>[1]) {
    const owner = owners.get(number);
    return owner !== undefined && onTaskOrigin(owner, session);
  }

  function startBatch(
    work: Work[],
    { signal: caller, background = false, acknowledgeOnStart, withholdReplies, recordLaunch, onUpdate }: Caller,
  ) {
    const pendingReceipt = background && acknowledgeOnStart;
    if (closing) throw new Error("This TaskCrew session has shut down.");
    let respond!: (result: Acknowledgement) => void;
    const receipt = new Promise<Acknowledgement>((resolve) => (respond = resolve));
    let listener: ReturnType<typeof addAbortListener> | undefined;
    const detachCaller = () => {
      listener?.[Symbol.dispose]();
      listener = undefined;
    };
    const acknowledge = () =>
      respond({ background: true, tasks: tasks.map(({ number, view }) => ({ number, status: view.status })) });
    const activeBatch = () => tasks.filter(({ number }) => active.has(number)).map(({ number }) => number);
    const moveTargets = () =>
      closing ||
      caller?.aborted ||
      background ||
      !tasks.some(({ movable }) => movable) ||
      tasks.some(({ cancelling }) => cancelling)
        ? []
        : activeBatch();
    const move = () => {
      if (moveTargets().length === 0) return false;
      background = true;
      detachCaller();
      acknowledge();
      for (const task of tasks) task.moveToBackground();
      for (const task of tasks) if (board.get(task.view.id)) task.publish();
      return true;
    };
    let ready = false;
    const report = () => {
      if (ready) onUpdate?.(tasks.map(({ view }) => view));
    };
    const tasks = work.map(({ kind, identity, run, deadline, timeoutMs, moveAfterMs, commandOutput }) => {
      const number = board.nextNumber();
      let view: ManagedView = {
        id: String(number),
        kind,
        mode: background ? "background" : "foreground",
        status: "queued",
        agent: "",
        task: "",
        ...identity,
        ...(commandOutput && { commandOutput }),
        ...(timeoutMs !== undefined && { timeoutMs }),
        usage: emptyUsage,
        output: "",
        tools: [],
      };
      let finish!: (result: RunResult) => void;
      const final = new Promise<RunResult>((resolve) => (finish = resolve));
      const controller = new AbortController();
      const { signal } = controller;
      let executionEnded = false;
      let steer: Steer | undefined;
      let executionTimeout: string | undefined;
      let clearDeadline: (() => void) | undefined;
      let clearAutoMove: (() => void) | undefined;
      let cleanupTimer: NodeJS.Timeout | undefined;
      const publish = () =>
        board.set(withholdReplies && FINAL_STATUSES.includes(view.status) ? withholdReply(view) : view);
      const update = (change: Partial<ManagedView>) => {
        view = { ...view, ...change };
        publish();
        report();
      };
      const settle = (result: RunResult) => {
        if (!active.delete(number)) return;
        clearDeadline?.();
        clearAutoMove?.();
        clearTimeout(cleanupTimer);
        if (executionTimeout) {
          const error = [executionTimeout, result.error].filter(Boolean).join("\n");
          result = { ...result, status: "failed", error };
        }
        if (result.status !== "completed" && result.partialOutput === undefined && view.output) {
          result = { ...result, partialOutput: view.output };
        }
        if (commandOutput) result = { ...result, commandOutput };
        const { status, usage, error, output = result.partialOutput ?? "" } = result;
        results.set(number, result);
        finish(result);
        update({
          status,
          endedAt: Date.now(),
          usage,
          tools: view.tools.flatMap((tool, index) =>
            tool.state === "running" ? [] : [{ number: index + 1, ...tool }],
          ),
          output: commandOutput ? output : output.slice(-MAX_VIEW_CHARS),
          ...(error && { error }),
        });
      };
      const cancel = (reason?: unknown) => {
        if (signal.aborted || !active.has(number)) return;
        clearDeadline?.();
        clearAutoMove?.();
        controller.abort(reason);
        cleanupTimer = setTimeout(() => {
          settle({
            status: "failed",
            error: "Cancellation could not confirm that the task stopped.",
            usage: view.usage,
          });
        }, cleanupTimeoutMs);
      };
      active.set(number, {
        final,
        move,
        activeBatch,
        moveTargets,
        cancel,
        requestCancellation() {
          if (signal.aborted) return "pending";
          if (executionEnded) return "finished";
          cancel();
          return "requested";
        },
        async steer(message, callerSignal) {
          if (kind !== "agent") throw new Error(`Task #${number} is not a subagent.`);
          if (signal.aborted || executionEnded) throw new Error(`Task #${number} is no longer steerable.`);
          if (waitingForSlot(view)) {
            throw new Error(`Task #${number} is queued and cannot be steered yet.`);
          }
          if (!steer) throw new Error(`Task #${number} is still starting and is not ready to steer.`);
          return steer(message, callerSignal);
        },
      });
      return {
        number,
        final,
        get view() {
          return view;
        },
        get movable() {
          return view.status === "running" && !executionEnded;
        },
        get cancelling() {
          return signal.aborted && active.has(number);
        },
        moveToBackground() {
          clearAutoMove?.();
          view = { ...view, mode: "background" };
        },
        publish,
        cancel,
        rollback() {
          controller.abort();
          settle({ status: "cancelled", usage: view.usage });
        },
        begin() {
          if (typeof run !== "function") {
            settle(run);
            return;
          }
          if (!signal.aborted && deadline !== undefined) clearDeadline = atDeadline(deadline, cancel);
          publish();
          void Promise.resolve()
            .then(() => {
              signal.throwIfAborted();
              return run({
                signal,
                onPrepare() {
                  update({ dispatched: false });
                },
                onStart() {
                  if (view.status !== "queued" || signal.aborted) return;
                  const startedAt = Date.now();
                  update({ status: "running", startedAt, ...(kind === "agent" && { dispatched: false }) });
                  if (signal.aborted) return;
                  if (timeoutMs !== undefined) {
                    clearDeadline = atDeadline(startedAt + timeoutMs, () => {
                      executionTimeout = `Execution timed out after ${formatTimeout(timeoutMs)}.`;
                      cancel(new DOMException(executionTimeout, "TimeoutError"));
                    });
                  }
                  if (pendingReceipt) {
                    detachCaller();
                    acknowledge();
                  } else if (!background && moveAfterMs !== undefined) {
                    clearAutoMove = atDeadline(startedAt + moveAfterMs, move);
                  }
                },
                onDispatch() {
                  if (active.has(number) && !signal.aborted) update({ dispatched: true });
                },
                onExecutionEnd() {
                  executionEnded = true;
                  clearDeadline?.();
                  clearAutoMove?.();
                },
                onSteeringReady(send) {
                  steer = send;
                },
                onProgress(progress) {
                  if (active.has(number))
                    update(commandOutput ? progress : { ...progress, output: progress.output.slice(-MAX_VIEW_CHARS) });
                },
                onHistory(history) {
                  if (active.has(number)) update({ history });
                },
              });
            })
            .then(settle, (error: unknown) => {
              settle(
                signal.aborted &&
                  (error === signal.reason ||
                    (error instanceof Error &&
                      error.name === "AbortError" &&
                      error.cause === signal.reason &&
                      errorCode(error) === "ABORT_ERR"))
                  ? { status: "cancelled", usage: view.usage }
                  : {
                      status: "failed",
                      error: error instanceof Error ? error.message : String(error),
                      usage: view.usage,
                    },
              );
            });
        },
      };
    });
    const cancelAll = () => tasks.forEach(({ cancel }) => cancel(caller?.reason));
    if (caller?.aborted) cancelAll();
    else if ((!background || pendingReceipt) && caller) listener = addAbortListener(caller, cancelAll);
    const numbers = tasks.map(({ number }) => number);
    // No queued runner can start until this synchronous handoff succeeds.
    try {
      for (const task of tasks) task.begin();
      const owner = recordLaunch?.(numbers, background);
      ready = true;
      report();
      if (owner) for (const number of numbers) if (board.get(String(number))) owners.set(number, owner);
    } catch (error) {
      ready = false;
      detachCaller();
      // A subscriber may throw again when notified of cancellation. Still settle every member.
      const errors = [error];
      for (const task of tasks) {
        try {
          task.rollback();
        } catch (failure) {
          errors.push(failure);
        }
      }
      if (errors.length > 1) throw new AggregateError(errors, error instanceof Error ? error.message : String(error));
      throw error;
    }
    // Each runner gets its synchronous admission step before the receipt snapshots the queue.
    if (background && !pendingReceipt) queueMicrotask(acknowledge);
    const final = Promise.all(tasks.map(({ final }) => final)).finally(detachCaller);
    return { numbers, response: Promise.race([receipt, final]), final };
  }

  function start({
    signal,
    background,
    acknowledgeOnStart,
    onQueued,
    ...work
  }: Work &
    Pick<Caller, "signal" | "background" | "acknowledgeOnStart"> & {
      onQueued?(number: number): TaskOrigin | void;
    }) {
    const { numbers, response, final } = startBatch([work], {
      ...(signal && { signal }),
      background: background ?? false,
      acknowledgeOnStart: acknowledgeOnStart ?? false,
      ...(onQueued && { recordLaunch: ([number]) => onQueued(number!) }),
    });
    return {
      number: numbers[0]!,
      response: response.then((value) => (Array.isArray(value) ? value[0]! : value)),
      final: final.then(([result]) => result!),
    };
  }

  return {
    board,
    start,
    startBatch,
    inspect(number: number): ManagedView | undefined {
      const view = board.get(String(number));
      if (view?.kind && view.mode) return { ...view, kind: view.kind, mode: view.mode };
    },
    move: (number: number) => active.get(number)?.move() ?? false,
    activeBatch: (number: number) => active.get(number)?.activeBatch() ?? [],
    moveTargets: (number: number) => active.get(number)?.moveTargets() ?? [],
    cancel: (number: number) => active.get(number)?.cancel(),
    cancelOwned(number: number, session: Parameters<typeof onTaskOrigin>[1]) {
      if (ownsTask(number, session)) return active.get(number)?.requestCancellation() ?? "finished";
    },
    async steerOwned(
      number: number,
      session: Parameters<typeof onTaskOrigin>[1],
      message: string,
      signal?: AbortSignal,
    ) {
      if (!ownsTask(number, session)) {
        throw new Error(`Task #${number} is not available for control on this session branch.`);
      }
      const task = active.get(number);
      if (!task) throw new Error(`Task #${number} is no longer steerable.`);
      return task.steer(message, signal);
    },
    async wait(number: number): Promise<RunResult> {
      const task = active.get(number);
      if (task) return task.final;
      const result = results.get(number);
      if (!result) throw new Error(`No result for task #${number}.`);
      return result;
    },
    async shutdown(): Promise<void> {
      closing = true;
      const tasks = [...active.values()];
      for (const task of tasks) task.cancel();
      await Promise.all(tasks.map(({ final }) => final));
      unsubscribe();
    },
  };
}

export type TaskLifecycle = ReturnType<typeof createTaskLifecycle>;
