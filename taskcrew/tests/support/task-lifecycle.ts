import { setTimeout as sleep } from "node:timers/promises";
import { expect, vi } from "vitest";
import type { TaskExecution } from "../../src/lifecycle.js";
import type { TaskView } from "../../src/renderer.js";
import type { RunResult } from "../../src/runner.js";
import type { TaskOrigin } from "../../src/task-origin.js";
import type { createTaskBoard } from "../../src/tool.js";
import { gate } from "./display.js";
import { cancelled } from "./run-results.js";
import type { withPendingWork } from "./temp-dir.js";

interface StartTask {
  kind: "shell" | "agent";
  run(execution: TaskExecution): Promise<RunResult>;
  signal?: AbortSignal;
  background?: boolean;
  deadline?: number;
  onQueued?(number: number): TaskOrigin;
}

type TaskViewWithMode = TaskView & { kind: StartTask["kind"]; mode: "foreground" | "background" };

type Acknowledgement = {
  background: true;
  tasks: { number: number; status: TaskView["status"] }[];
};

export interface TaskLifecycle {
  start(options: StartTask): { number: number; response: Promise<RunResult | Acknowledgement> };
  inspect(number: number): TaskViewWithMode | undefined;
  move(number: number): boolean;
  cancel(number: number): unknown;
  wait(number: number): Promise<RunResult>;
  shutdown(): Promise<void>;
}

export type CreateLifecycle = (options: {
  board: ReturnType<typeof createTaskBoard>;
  cleanupTimeoutMs?: number;
}) => TaskLifecycle;

export type Track = Parameters<Parameters<typeof withPendingWork>[0]>[0];

export { cancelled };

export function trackWithin<T>(track: Track, work: Promise<T>, description: string, release: () => void) {
  // A timed-out assertion must not let cleanup finish ahead of the operation it was waiting for.
  return track(within(track(work, release), description), () => {});
}

export async function within<T>(work: Promise<T>, description: string): Promise<T> {
  const timer = new AbortController();
  try {
    return await Promise.race([
      work,
      sleep(5_000, undefined, { signal: timer.signal, ref: false }).then(() => {
        throw new Error(`Timed out waiting for ${description}`);
      }),
    ]);
  } finally {
    timer.abort();
  }
}

export function holdTask(track: Track, lifecycle: TaskLifecycle, options: Omit<StartTask, "run">) {
  const released = gate();
  let result: RunResult = cancelled;
  const run = vi.fn((_execution: TaskExecution) =>
    track(
      released.opened.then(() => result),
      released.open,
    ),
  );
  const { number, response } = lifecycle.start({ ...options, run });
  return {
    number,
    run,
    response: trackWithin(track, response, `task ${number} caller response`, released.open),
    final: trackWithin(track, lifecycle.wait(number), `task ${number} final result`, released.open),
    async execution() {
      await vi.waitFor(() => expect(run).toHaveBeenCalledOnce(), { timeout: 1_000 });
      return run.mock.calls[0]![0];
    },
    finish(next: RunResult) {
      result = next;
      released.open();
    },
    release: released.open,
  };
}
