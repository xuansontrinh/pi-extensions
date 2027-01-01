import { performance } from "node:perf_hooks";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { loadConfig } from "../../src/config.js";
import { createTaskLifecycle } from "../../src/lifecycle.js";
import { createScheduler } from "../../src/scheduler.js";
import { createSubagentTool, createTaskBoard, type ToolContext, type ToolResult } from "../../src/tool.js";
import { toolContext } from "../support/delegation.js";
import { localReply } from "../support/local-pi.js";
import type { ScenarioContext } from "./harness.js";
import { setupLocalWorkload, TASK, WORKLOAD_TIMEOUT_MS } from "./local-workload.js";
import { assertSampleCount } from "./measure.js";
import type { ScenarioResult } from "./report.js";

interface Settings {
  samples: number;
  mode: "foreground" | "background";
  taskCount: 1 | 2 | 3;
  concurrency: 2;
}

interface BatchEvents {
  onScheduled(index: number): void;
  onStarted(index: number): void;
  onCompleted(index: number): void;
  onAcknowledged(): void;
}
type Execute = (context: ScenarioContext, settings: Settings, events: BatchEvents) => Promise<void>;

async function prepareDelegation(context: ScenarioContext, settings: Settings): Promise<Execute> {
  const requests = await setupLocalWorkload(context, settings);
  const { agentDir, cwd, signal } = context;
  const config = await loadConfig(context);
  if (
    config.maxConcurrency !== settings.concurrency ||
    config.subagentExecution !== settings.mode ||
    config.history.problem
  ) {
    throw new Error("Synthetic delegation configuration failed");
  }
  const scheduler = createScheduler(config);
  const lifecycle = createTaskLifecycle({ board: createTaskBoard() });
  context.onCleanup(lifecycle.shutdown);
  const ctx = { ...toolContext(cwd), sessionManager: SessionManager.inMemory(cwd) } as unknown as ToolContext;
  let batch: { events: BatchEvents; nextIndex: number };
  const tool = createSubagentTool({
    agentDir,
    config,
    lifecycle,
    scheduler: {
      ...scheduler,
      schedule(work, signal) {
        const { events, nextIndex: index } = batch;
        batch.nextIndex++;
        events.onScheduled(index);
        return scheduler.schedule(async () => {
          events.onStarted(index);
          const result = await work();
          events.onCompleted(index);
          return result;
        }, signal);
      },
    },
  });
  const tasks = Array.from({ length: settings.taskCount }, () => ({ ...TASK }));
  const input = tasks.length === 1 ? TASK : { tasks };
  const expected =
    tasks.length === 1
      ? localReply
      : JSON.stringify(tasks.map(({ agent }) => ({ agent, status: "completed", output: localReply })));
  return async (_context, _settings, events) => {
    batch = { events, nextIndex: 0 };
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(WORKLOAD_TIMEOUT_MS)]);
    let closing: Promise<void> | undefined;
    const stop = () => {
      // A background receipt detaches caller cancellation, so stop the owning lifecycle on timeout.
      closing = lifecycle.shutdown();
      void closing.catch(() => undefined);
    };
    deadline.addEventListener("abort", stop, { once: true });
    try {
      let final: Promise<ToolResult> | undefined;
      deadline.throwIfAborted();
      const receipt = await tool.execute("synthetic", input, deadline, undefined, ctx, false, (result) => {
        final = result;
        void final.catch(() => undefined);
      });
      if ("background" in receipt.details) events.onAcknowledged();
      const result = final ? await final : receipt;
      deadline.throwIfAborted();
      if (result.isError || result.content[0]?.text !== expected || requests.splice(0).length !== tasks.length) {
        throw new Error("Synthetic batch did not return every scripted reply");
      }
    } finally {
      deadline.removeEventListener("abort", stop);
      await closing;
    }
  };
}

export async function measureDelegation(
  context: ScenarioContext,
  settings: Settings,
  { now = () => performance.now(), execute }: { now?: () => number; execute?: Execute } = {},
): Promise<ScenarioResult> {
  const metrics = {
    submissionToCompletion: [] as number[],
    queueWait: [] as number[],
    execution: [] as number[],
    taskCompletion: [] as number[],
  };
  const acknowledgement: number[] = [];
  try {
    assertSampleCount(settings.samples);
    const run = execute ?? (await prepareDelegation(context, settings));
    for (let sample = 0; sample < settings.samples; sample++) {
      const timings = Array.from(
        { length: settings.taskCount },
        (): { queued?: number; started?: number; completed?: number } => ({}),
      );
      let acknowledged: number | undefined;
      const events: BatchEvents = {
        onScheduled: (index) => {
          timings[index]!.queued ??= now();
        },
        onStarted: (index) => {
          timings[index]!.started ??= now();
        },
        onCompleted: (index) => {
          timings[index]!.completed ??= now();
        },
        onAcknowledged() {
          if (settings.mode === "background") acknowledged ??= now();
        },
      };
      const submitted = now();
      await run(context, settings, events);
      metrics.submissionToCompletion.push(now() - submitted);
      if (settings.mode === "background") {
        if (acknowledged === undefined) return { status: "incomplete", reason: "missing-timing-event" };
        acknowledgement.push(acknowledged - submitted);
      }
      for (const { queued, started, completed } of timings) {
        if (queued === undefined || started === undefined || completed === undefined) {
          return { status: "incomplete", reason: "missing-timing-event" };
        }
        metrics.queueWait.push(started - queued);
        metrics.execution.push(completed - started);
        metrics.taskCompletion.push(completed - submitted);
      }
    }
    return { status: "success", metrics: settings.mode === "background" ? { ...metrics, acknowledgement } : metrics };
  } catch {
    return { status: "failed", reason: "execution-error" };
  }
}
