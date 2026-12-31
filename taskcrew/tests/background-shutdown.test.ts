import { spawn } from "node:child_process";
import { once } from "node:events";
import { setImmediate as nextTurn } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { fauxProvider } from "@earendil-works/pi-ai";
import { createAgentSessionRuntime, SessionManager, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { expect, it, onTestFinished, vi } from "vitest";
import subagentExtension from "../index.js";
import { createTaskLifecycle } from "../src/lifecycle.js";
import { createTaskBoard } from "../src/tool.js";
import { emptyUsage } from "../src/types.js";
import { completed, delegationHome } from "./support/delegation.js";
import { createOfflineSession } from "./support/display.js";
import { stopOnFinish } from "./support/processes.js";
import { cancelled, holdTask, trackWithin, type CreateLifecycle } from "./support/task-lifecycle.js";
import { withPendingWork } from "./support/temp-dir.js";

const createLifecycle: CreateLifecycle = createTaskLifecycle;

it.each(["agent", "shell"] as const)("interrupts foreground work without stopping a moved %s", async (kind) => {
  const lifecycle = createLifecycle({ board: createTaskBoard() });
  const caller = new AbortController();
  await withPendingWork(async (track) => {
    const foreground = holdTask(track, lifecycle, {
      kind: kind === "shell" ? "agent" : "shell",
      signal: caller.signal,
    });
    const moved = holdTask(track, lifecycle, { kind, signal: caller.signal });
    const [foregroundRun, movedRun] = await Promise.all([foreground.execution(), moved.execution()]);
    foregroundRun.onStart();
    movedRun.onStart();
    expect(lifecycle.move(moved.number)).toBe(true);
    expect(await moved.response).toMatchObject({
      background: true,
      tasks: [{ number: moved.number, status: "running" }],
    });

    caller.abort();
    await vi.waitFor(() => expect(foregroundRun.signal.aborted).toBe(true));
    foreground.finish(cancelled);
    expect(await foreground.response).toMatchObject({ status: "cancelled" });
    expect(await foreground.final).toEqual(await foreground.response);
    expect(movedRun.signal.aborted).toBe(false);
    expect(lifecycle.inspect(moved.number)).toMatchObject({ mode: "background", status: "running" });

    moved.finish(completed("still running after interruption"));
    expect(await moved.final).toMatchObject({ status: "completed", output: "still running after interruption" });
  });
});

const sessionEnds = [
  { reason: "session replacement", end: (runtime: Runtime) => runtime.newSession() },
  { reason: "reload", end: (runtime: Runtime) => runtime.session.reload() },
  { reason: "exit", end: (runtime: Runtime) => runtime.dispose() },
];
type Runtime = Awaited<ReturnType<typeof createAgentSessionRuntime>>;

it.each(sessionEnds)(
  "$reason cancels foreground and background tasks and waits for both to finish cleanup",
  { timeout: 20_000 },
  async ({ reason, end }) => {
    const home = await delegationHome();
    const lifecycle = createLifecycle({ board: createTaskBoard(), cleanupTimeoutMs: 2_000 });
    let injected = false;
    const extension: ExtensionFactory = (pi) => {
      if (injected) return subagentExtension(pi);
      injected = true;
      return subagentExtension(pi, { lifecycle });
    };
    const model = fauxProvider();
    const runtime = await createAgentSessionRuntime(
      (options) => createOfflineSession(model, { ...options, extensions: [extension] }),
      { ...home, sessionManager: SessionManager.inMemory(home.cwd) },
    );
    let disposed = false;
    onTestFinished(async () => {
      if (!disposed) await runtime.dispose();
    });
    const bind = (session: Runtime["session"]) => session.bindExtensions({ mode: "rpc" });
    runtime.setRebindSession(bind);
    await bind(runtime.session);

    await withPendingWork(async (track) => {
      const foreground = holdTask(track, lifecycle, { kind: "agent" });
      const background = holdTask(track, lifecycle, { kind: "shell", background: true });
      const [foregroundRun, backgroundRun] = await Promise.all([foreground.execution(), background.execution()]);
      foregroundRun.onStart();
      backgroundRun.onStart();
      expect(await background.response).toMatchObject({ background: true });

      const ended = vi.fn();
      const ending = trackWithin(
        track,
        end(runtime).then((result) => {
          disposed = reason === "exit";
          ended();
          return result;
        }),
        "Pi session shutdown",
        () => {
          foreground.release();
          background.release();
        },
      );
      await vi.waitFor(() =>
        expect([foregroundRun.signal.aborted, backgroundRun.signal.aborted]).toEqual([true, true]),
      );
      foreground.finish(cancelled);
      expect(await foreground.final).toMatchObject({ status: "cancelled" });
      await nextTurn();
      expect(ended).not.toHaveBeenCalled();

      background.finish(cancelled);
      const result = await ending;
      if (result) expect(result.cancelled).toBe(false);
      expect(await background.final).toMatchObject({ status: "cancelled" });
    });
  },
);

it("bounds shutdown when cancellation cannot confirm cleanup and retains the failed result", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const cleanupTimeoutMs = 100;
  const lifecycle = createLifecycle({ board: createTaskBoard(), cleanupTimeoutMs });
  await withPendingWork(async (track) => {
    const task = holdTask(track, lifecycle, { kind: "shell", background: true });
    const { signal, onStart, onProgress } = await task.execution();
    onStart();
    onProgress({ output: "unconfirmed cleanup output", tools: [], usage: emptyUsage });
    const stopped = vi.fn();
    const shutdown = trackWithin(track, lifecycle.shutdown().then(stopped), "bounded shutdown", task.release);

    await vi.advanceTimersByTimeAsync(0);
    expect(signal.aborted).toBe(true);
    expect(stopped).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(cleanupTimeoutMs);
    expect(stopped).toHaveBeenCalledOnce();
    await shutdown;
    const result = await task.final;
    expect(result).toMatchObject({ status: "failed", partialOutput: "unconfirmed cleanup output" });

    task.finish(cancelled);
    await nextTurn();
    expect(
      await trackWithin(track, lifecycle.wait(task.number), "a second wait for the final result", task.release),
    ).toEqual(result);
  });
});

it(
  "allows the parent process to exit naturally after cancelling work with a pending deadline",
  { timeout: 15_000 },
  async () => {
    const script = fileURLToPath(new URL("./fixtures/background-shutdown.mjs", import.meta.url));
    const parent = stopOnFinish(spawn(process.execPath, [script], { stdio: ["ignore", "ignore", "inherit"] }));

    expect(await once(parent, "exit", { signal: AbortSignal.timeout(10_000) })).toEqual([0, null]);
  },
);
