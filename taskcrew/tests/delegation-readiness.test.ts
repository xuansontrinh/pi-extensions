import { AssertionError } from "node:assert";
import { readFile } from "node:fs/promises";
import { expect, it, onTestFinished, vi } from "vitest";
import { settingsFile } from "../src/config.js";
import { runAgent } from "../src/runner.js";
import { delayOperation, waitPastShortDeadline } from "./fixtures/short-wait.js";
import {
  callTool,
  completed,
  delegationHome,
  globalAgentsDir,
  holdRuns,
  loadExtension,
  startedTasks,
  toolContext,
  waitForStartedTasks,
  writeAgent,
  writeProjectAgent,
} from "./support/delegation.js";
import { gate, scout } from "./support/display.js";
import { patient } from "./support/inspection.js";
import { withPendingWork } from "./support/temp-dir.js";

vi.mock("../src/runner.js");

async function configuredSession(maxConcurrency: number) {
  const home = await delegationHome({ maxConcurrency, subagentExecution: "foreground" });
  await writeAgent(globalAgentsDir(home), "scout");
  const ctx = toolContext(home.cwd);
  const extension = await loadExtension();
  await extension.startSession(ctx);
  return { ...extension, ctx, home, runs: holdRuns() };
}

async function delayedSession(maxConcurrency: number) {
  const session = await configuredSession(maxConcurrency);
  const { runs, tool, ctx } = session;
  const start = delayOperation(vi.mocked(runAgent).getMockImplementation()!);
  vi.mocked(runAgent).mockImplementation(start.run);
  const cancel = new AbortController();
  const settlements: Promise<unknown>[] = [];
  onTestFinished(async () => {
    cancel.abort();
    start.release();
    await Promise.all(settlements);
  });
  return {
    ...session,
    call(params: unknown, context = ctx) {
      const work = callTool(tool, params, context, cancel.signal);
      settlements.push(Promise.allSettled([work]));
      return work;
    },
    waitForFirstStarts(count: number) {
      return waitPastShortDeadline(
        () => expect(runs).toHaveLength(count),
        `to have a length of ${count} but got +0`,
        () => waitForStartedTasks(runs, count),
        start.release,
      );
    },
  };
}

it(
  "waits for two starts under the configured concurrency limit and drains calls in order",
  { timeout: 30_000 },
  async () => {
    const { call, runs, waitForFirstStarts } = await delayedSession(2);
    const batch = call({ tasks: ["p0", "p1", "p2"].map(scout) });
    await waitForFirstStarts(2);
    const single = call(scout("s0"));

    expect(startedTasks(runs)).toEqual(["p0", "p1"]);
    for (const run of runs) run.finish(completed("done"));
    await waitForStartedTasks(runs, 4);
    expect(startedTasks(runs)).toEqual(["p0", "p1", "p2", "s0"]);
    for (const run of runs.slice(2)) run.finish(completed("done"));
    await Promise.all([batch, single]);
  },
);

it.each(["quit", "reload", "new", "resume", "fork"] as const)(
  "waits for one running task before session %s aborts it without starting queued work",
  { timeout: 30_000 },
  async (reason) => {
    const { call, ctx, runs, shutdown, waitForFirstStarts } = await delayedSession(1);
    const batch = call({ tasks: ["running", "queued", "also queued"].map(scout) });
    await waitForFirstStarts(1);

    await shutdown(reason, ctx);
    await Promise.allSettled([batch]);
    expect(runs[0]?.options.signal?.aborted).toBe(true);
    expect(startedTasks(runs)).toEqual(["running"]);
  },
);

it(
  "waits for the first start and keeps a call awaiting approval ahead of a later call",
  { timeout: 30_000 },
  async () => {
    const { call, home, runs, waitForFirstStarts } = await delayedSession(1);
    await writeProjectAgent(home, "local");
    const approval = gate();
    onTestFinished(approval.open);
    const confirm = vi.fn(async () => {
      await approval.opened;
      return true;
    });
    const approving = toolContext(home.cwd, { hasUI: true, ui: { confirm } });
    const first = call(scout("first"));
    await waitForFirstStarts(1);
    const second = call({ agent: "local", task: "second" }, approving);
    const third = call(scout("third"));
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledOnce(), patient);
    expect(startedTasks(runs)).toEqual(["first"]);

    approval.open();
    runs[0]!.finish(completed("first"));
    await waitForStartedTasks(runs, 2);
    expect(startedTasks(runs)).toEqual(["first", "second"]);
    runs[1]!.finish(completed("second"));
    await waitForStartedTasks(runs, 3);
    expect(startedTasks(runs)).toEqual(["first", "second", "third"]);
    runs[2]!.finish(completed("third"));
    await Promise.all([first, second, third]);
  },
);

it("rejects within a deadline rather than treating extra starts as ready", { timeout: 30_000 }, async () => {
  const { call, runs, waitForFirstStarts } = await delayedSession(2);
  call({ tasks: ["first", "second"].map(scout) });
  await waitForFirstStarts(2);
  await expect(waitForStartedTasks(runs, 1)).rejects.toThrow();
});

it(
  "cancels and settles a pending delegation before returning the original assertion failure",
  { timeout: 30_000 },
  async () => {
    const { ctx, home, runs, tool } = await configuredSession(1);
    const failure = new AssertionError({ message: "early delegation assertion" });
    const cancel = new AbortController();
    let settingsAtSettlement: unknown;
    await expect(
      withPendingWork(async (track) => {
        const call = callTool(tool, { tasks: ["running", "queued"].map(scout) }, ctx, cancel.signal).finally(
          async () => {
            settingsAtSettlement = JSON.parse(await readFile(settingsFile(home.agentDir), "utf8"));
          },
        );
        track(call, () => cancel.abort());
        await vi.waitFor(() => expect(runs).toHaveLength(1), patient);
        throw failure;
      }),
    ).rejects.toBe(failure);

    expect(settingsAtSettlement).toEqual({ maxConcurrency: 1, subagentExecution: "foreground" });
    expect(runs[0]?.options.signal?.aborted).toBe(true);
    expect(startedTasks(runs)).toEqual(["running"]);
  },
);
