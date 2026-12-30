import { addAbortListener } from "node:events";
import { BUDGET_MS } from "./process-ownership.js";
import { MAX_VIEW_CHARS, type TaskView } from "./renderer.js";
import type { RunResult } from "./runner.js";
import type { createTaskBoard } from "./tool.js";
import { emptyUsage, type Progress } from "./types.js";
import { FINAL_STATUSES, withholdReply } from "./verification.js";

type TaskBoard = ReturnType<typeof createTaskBoard>;
type ManagedView = TaskView & Required<Pick<TaskView, "kind" | "mode">>;

export interface TaskExecution {
  signal: AbortSignal;
  onStart(): void;
  onExecutionEnd(): void;
  onProgress(progress: Progress): void;
  onHistory(history: NonNullable<TaskView["history"]>): void;
}

interface Work {
  kind: ManagedView["kind"];
  identity?: Pick<TaskView, "agent" | "task" | "title" | "model" | "thinkingLevel">;
  run: ((execution: TaskExecution) => Promise<RunResult>) | RunResult;
  deadline?: number;
  timeoutMs?: number;
  moveAfterMs?: number;
  commandOutput?: TaskView["commandOutput"];
}

interface Caller {
  signal?: AbortSignal;
  background?: boolean;
  acknowledgeOnStart?: boolean;
  withholdReplies?: boolean;
  onUpdate?(views: TaskView[]): void;
}

interface Acknowledgement {
  background: true;
  tasks: { number: number; status: TaskView["status"] }[];
}

interface ActiveTask {
  final: Promise<RunResult>;
  move(): boolean;
  cancel(reason?: unknown): void;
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
  const unsubscribe = board.subscribe((_view, removed) => {
    for (const id of removed) results.delete(Number(id));
  });
  let closing = false;

  function startBatch(
    work: Work[],
    { signal: caller, background = false, acknowledgeOnStart, withholdReplies, onUpdate }: Caller,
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
    const move = () => {
      if (
        closing ||
        caller?.aborted ||
        background ||
        !tasks.some(({ movable }) => movable) ||
        tasks.some(({ cancelling }) => cancelling)
      ) {
        return false;
      }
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
        usage: emptyUsage,
        output: "",
        tools: [],
      };
      let finish!: (result: RunResult) => void;
      const final = new Promise<RunResult>((resolve) => (finish = resolve));
      const controller = new AbortController();
      const { signal } = controller;
      let executionEnded = false;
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
      active.set(number, { final, move, cancel });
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
                onStart() {
                  if (view.status !== "queued" || signal.aborted) return;
                  const startedAt = Date.now();
                  update({ status: "running", startedAt });
                  if (signal.aborted) return;
                  if (timeoutMs !== undefined) {
                    clearDeadline = atDeadline(startedAt + timeoutMs, () =>
                      cancel(new DOMException("Command execution timed out.", "TimeoutError")),
                    );
                  }
                  if (pendingReceipt) {
                    detachCaller();
                    acknowledge();
                  } else if (!background && moveAfterMs !== undefined) {
                    clearAutoMove = atDeadline(startedAt + moveAfterMs, move);
                  }
                },
                onExecutionEnd() {
                  executionEnded = true;
                  clearDeadline?.();
                  clearAutoMove?.();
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
                signal.aborted && error === signal.reason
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
    for (const task of tasks) task.begin();
    ready = true;
    report();
    if (background && !pendingReceipt) acknowledge();
    const final = Promise.all(tasks.map(({ final }) => final)).finally(detachCaller);
    return { numbers: tasks.map(({ number }) => number), response: Promise.race([receipt, final]), final };
  }

  function start({
    signal,
    background,
    acknowledgeOnStart,
    ...work
  }: Work & Pick<Caller, "signal" | "background" | "acknowledgeOnStart">) {
    const { numbers, response, final } = startBatch([work], {
      ...(signal && { signal }),
      background: background ?? false,
      acknowledgeOnStart: acknowledgeOnStart ?? false,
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
    cancel: (number: number) => active.get(number)?.cancel(),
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
