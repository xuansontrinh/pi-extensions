import { describe, expect, it, vi } from "vitest";
import { measureDelegation } from "./benchmarks/delegation.js";
import { type BenchmarkContext, makeBenchmarkContext } from "./support/benchmark-context.js";

type BatchEvents = {
  onScheduled: (index: number) => void;
  onStarted: (index: number) => void;
  onCompleted: (index: number) => void;
  onAcknowledged: () => void;
};

const timeline = [
  [0, "onScheduled", 0],
  [1, "onScheduled", 1],
  [2, "onStarted", 0],
  [4, "onStarted", 1],
  [8, "onAcknowledged"],
  [11, "onScheduled", 2],
  [60, "onCompleted", 1],
  [60, "onStarted", 2],
  [100, "onCompleted", 0],
  [130, "onCompleted", 2],
] as const;

function scriptedBatches(missing?: keyof BatchEvents) {
  let time = 100;
  let sample = 0;
  const now = vi.fn(() => time);
  const execute = vi.fn(
    async (
      _context: BenchmarkContext,
      { mode, taskCount }: { mode: "foreground" | "background"; taskCount: number },
      events: BatchEvents,
    ) => {
      const submitted = time;
      const delay = 10 * sample++;
      for (const [elapsed, event, index] of timeline) {
        if (event === "onAcknowledged") {
          if (mode === "background" && missing !== event) {
            time = submitted + delay + elapsed;
            events.onAcknowledged();
          }
        } else if (index < taskCount) {
          time = submitted + delay + elapsed;
          if (index !== 1 || missing !== event) events[event](index);
        }
      }
      await Promise.resolve();
      time += 7;
    },
  );
  return { now, execute };
}

const workloads = [
  { taskCount: 1, queueWait: [2], execution: [98], taskCompletion: [100], batch: 107 },
  { taskCount: 2, queueWait: [2, 3], execution: [98, 56], taskCompletion: [100, 60], batch: 107 },
  { taskCount: 3, queueWait: [2, 3, 49], execution: [98, 56, 70], taskCompletion: [100, 60, 130], batch: 137 },
] as const;

describe.each(["foreground", "background"] as const)("%s delegation", (mode) => {
  it.each(workloads)(
    "times the $taskCount-task batch through final resolution, reporting task timings in submission order and acknowledgement only in background",
    async ({ taskCount, queueWait, execution, taskCompletion, batch }) => {
      const context = await makeBenchmarkContext();
      const settings = { samples: 2, mode, taskCount, concurrency: 2 as const };
      const dependencies = scriptedBatches();

      const result = await measureDelegation(context, settings, dependencies);

      const metrics = {
        submissionToCompletion: [batch, batch + 10],
        queueWait: [...queueWait, ...queueWait],
        execution: [...execution, ...execution],
        taskCompletion: [...taskCompletion, ...taskCompletion.map((elapsed) => elapsed + 10)],
        ...(mode === "background" ? { acknowledgement: [8, 18] } : {}),
      };
      expect(result).toStrictEqual({ status: "success", metrics });
      expect(dependencies.execute.mock.calls.map(([context, settings]) => [context, settings])).toEqual([
        [context, settings],
        [context, settings],
      ]);
      for (const args of dependencies.now.mock.calls) expect(args).toEqual([]);
    },
  );
});

it.each(["onScheduled", "onStarted", "onCompleted", "onAcknowledged"] as const)(
  "returns incomplete without partial timings when a batch is missing %s",
  async (event) => {
    const context = await makeBenchmarkContext();

    await expect(
      measureDelegation(
        context,
        { samples: 1, mode: "background", taskCount: 2, concurrency: 2 },
        scriptedBatches(event),
      ),
    ).resolves.toEqual({ status: "incomplete", reason: "missing-timing-event" });
  },
);

it("returns a safe failure without timings when batch execution rejects", async () => {
  const context = await makeBenchmarkContext();

  await expect(
    measureDelegation(
      context,
      { samples: 1, mode: "foreground", taskCount: 1, concurrency: 2 },
      {
        now: () => 100,
        async execute() {
          throw new Error("Synthetic private path: /private/delegation");
        },
      },
    ),
  ).resolves.toEqual({ status: "failed", reason: "execution-error" });
});
