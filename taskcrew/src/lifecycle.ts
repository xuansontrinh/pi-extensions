import { addAbortListener } from "node:events";
import { BUDGET_MS } from "./process-ownership.js";
import { MAX_VIEW_CHARS, type TaskView } from "./renderer.js";
import type { RunResult } from "./runner.js";
import type { createTaskBoard } from "./tool.js";
import { emptyUsage, type Progress } from "./types.js";

type TaskBoard = ReturnType<typeof createTaskBoard>;
type ManagedView = TaskView & Required<Pick<TaskView, "kind" | "mode">>;

interface Execution {
  signal: AbortSignal;
  onStart(): void;
  onProgress(progress: Progress): void;
}

interface StartTask {
  kind: ManagedView["kind"];
  run(execution: Execution): Promise<RunResult>;
  signal?: AbortSignal;
  background?: boolean;
  deadline?: number;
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

  function start({ kind, run, signal: caller, background = false, deadline }: StartTask) {
    if (closing) throw new Error("This TaskCrew session has shut down.");
    const number = board.nextNumber();
    let view: ManagedView = {
      id: String(number),
      kind,
      mode: background ? "background" : "foreground",
      status: "queued",
      agent: "",
      task: "",
      usage: emptyUsage,
      output: "",
      tools: [],
    };
    let respond!: (result: RunResult | Acknowledgement) => void;
    const response = new Promise<RunResult | Acknowledgement>((resolve) => (respond = resolve));
    let finish!: (result: RunResult) => void;
    const final = new Promise<RunResult>((resolve) => (finish = resolve));
    const controller = new AbortController();
    let listener: ReturnType<typeof addAbortListener> | undefined;
    let deadlineTimer: NodeJS.Timeout | undefined;
    let cleanupTimer: NodeJS.Timeout | undefined;
    const detachCaller = () => {
      listener?.[Symbol.dispose]();
      listener = undefined;
    };
    const acknowledge = () => respond({ background: true, tasks: [{ number, status: view.status }] });
    const publish = (change: Partial<ManagedView>) => {
      view = { ...view, ...change };
      board.set(view);
    };
    const settle = (result: RunResult) => {
      if (!active.delete(number)) return;
      detachCaller();
      clearTimeout(deadlineTimer);
      clearTimeout(cleanupTimer);
      if (result.status !== "completed" && result.partialOutput === undefined && view.output) {
        result = { ...result, partialOutput: view.output };
      }
      const { status, usage, error, output = result.partialOutput ?? "" } = result;
      view = {
        ...view,
        status,
        endedAt: Date.now(),
        usage,
        output: output.slice(-MAX_VIEW_CHARS),
        ...(error && { error }),
      };
      results.set(number, result);
      if (view.mode === "foreground") respond(result);
      finish(result);
      board.set(view);
    };
    const cancel = (reason?: unknown) => {
      if (controller.signal.aborted) return;
      detachCaller();
      clearTimeout(deadlineTimer);
      controller.abort(reason);
      cleanupTimer = setTimeout(() => {
        settle({ status: "failed", error: "Cancellation could not confirm that the task stopped.", usage: view.usage });
      }, cleanupTimeoutMs);
    };

    active.set(number, {
      final,
      move() {
        if (
          closing ||
          caller?.aborted ||
          controller.signal.aborted ||
          view.status !== "running" ||
          view.mode === "background"
        ) {
          return false;
        }
        detachCaller();
        acknowledge();
        publish({ mode: "background" });
        return true;
      },
      cancel,
    });
    if (caller?.aborted) cancel(caller.reason);
    else {
      if (!background && caller) listener = addAbortListener(caller, () => cancel(caller.reason));
      if (deadline !== undefined) {
        const expire = () => {
          const remaining = deadline - Date.now();
          if (remaining <= 0) cancel();
          else deadlineTimer = setTimeout(expire, Math.min(remaining, 2 ** 31 - 1));
        };
        expire();
      }
    }
    if (background) acknowledge();
    board.set(view);

    void Promise.resolve()
      .then(() => {
        controller.signal.throwIfAborted();
        return run({
          signal: controller.signal,
          onStart() {
            if (view.status === "queued" && !controller.signal.aborted) {
              publish({ status: "running", startedAt: Date.now() });
            }
          },
          onProgress(progress) {
            if (active.has(number)) publish({ ...progress, output: progress.output.slice(-MAX_VIEW_CHARS) });
          },
        });
      })
      .then(settle, (error: unknown) => {
        settle(
          controller.signal.aborted && error === controller.signal.reason
            ? { status: "cancelled", usage: view.usage }
            : { status: "failed", error: error instanceof Error ? error.message : String(error), usage: view.usage },
        );
      });
    return { number, response };
  }

  return {
    board,
    start,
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
