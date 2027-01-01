import { setTimeout as sleep } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import { runAgent } from "../src/runner.js";
import {
  answerRuns,
  callTool,
  completed,
  delegationHome,
  failed,
  globalAgentsDir,
  holdRuns,
  loadExtension,
  saveProjectTrust,
  sessionTool,
  startedTasks,
  textOf,
  toolContext,
  waitForStartedTasks,
  writeAgent,
  writeProjectAgent,
  type Home,
  type RegisteredTool,
  type ToolContext,
} from "./support/delegation.js";
import { scout } from "./support/display.js";
import { patient } from "./support/readiness.js";
import { withPendingWork } from "./support/temp-dir.js";

vi.mock("../src/runner.js");

async function homeWithAgents(names: string[], config?: { maxConcurrency?: number; maxBatchSize?: number }) {
  const home = await delegationHome({ subagentExecution: "foreground", ...config });
  for (const name of names) await writeAgent(globalAgentsDir(home), name);
  return home;
}

async function startedExtension(home: Home, ctx: ToolContext = toolContext(home.cwd)) {
  const extension = await loadExtension();
  await extension.startSession(ctx);
  return { ...extension, ctx };
}

const resolvedSettings = () => vi.mocked(runAgent).mock.calls.map(([options]) => options.resolved);

describe("subagent tool registration", () => {
  it("registers the TaskCrew tools without overriding native tools", async () => {
    await homeWithAgents([]);

    const { tools } = await loadExtension();

    expect(tools.map((tool) => tool.name).sort()).toEqual([
      "subagent",
      "taskcrew_command",
      "taskcrew_control",
      "taskcrew_output",
    ]);
  });

  it("offers model and thinkingLevel on a single task and on each parallel task, without a thinking alias", async () => {
    await homeWithAgents([]);
    const { properties } = (await loadExtension()).tool.parameters;
    const taskProperties = properties["tasks"]?.items?.properties ?? {};

    for (const fields of [properties, taskProperties]) {
      expect(Object.keys(fields)).toEqual(expect.arrayContaining(["agent", "task", "model", "thinkingLevel"]));
      expect(fields).not.toHaveProperty("thinking");
    }
    expect(properties).toHaveProperty("tasks");
  });

  it.each([
    ["nothing to run", {}],
    [
      "a single task together with a batch",
      { agent: "scout", task: "Look", tasks: [{ agent: "scout", task: "Look" }] },
    ],
    ["an agent without a task", { agent: "scout" }],
    ["a task without an agent", { task: "Look" }],
    ["an empty batch", { tasks: [] }],
    ["a batch entry without a task", { tasks: [{ agent: "scout" }] }],
    ["a title that is not text", { agent: "scout", task: "Look", title: 7 }],
    ["a batch entry whose title shows nothing", { tasks: [{ agent: "scout", task: "Look", title: " \x1b[2J\n" }] }],
  ])("rejects %s without starting anything", async (_name, params) => {
    const home = await homeWithAgents(["scout"]);
    const runs = holdRuns();
    const { tool, ctx } = await startedExtension(home);

    await expect(callTool(tool, params, ctx)).rejects.toThrow();

    expect(runs).toHaveLength(0);
  });

  it("delegates a single task to the named agent and returns its reply unchanged", async () => {
    const home = await homeWithAgents(["scout"]);
    answerRuns(() => completed('{"verdict":"clean"}\n'));
    const { tool, ctx } = await startedExtension(home);

    const result = await callTool(tool, { agent: "scout", task: "Review the diff" }, ctx);

    expect(textOf(result)).toBe('{"verdict":"clean"}\n');
    expect(result.isError).not.toBe(true);
    expect(runAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        task: "Review the diff",
        cwd: home.cwd,
        agent: expect.objectContaining({ name: "scout" }),
      }),
    );
  });

  async function settingsResolvedForScout(params: unknown) {
    const home = await delegationHome();
    await writeAgent(globalAgentsDir(home), "scout", ["model: agent-model", "thinkingLevel: low"]);
    answerRuns(() => completed("done"));
    const { tool, ctx } = await startedExtension(home);
    await callTool(tool, params, ctx);
    return resolvedSettings();
  }

  it("lets a single task override the model and thinking level of its agent", async () => {
    const settings = await settingsResolvedForScout({
      agent: "scout",
      task: "Look",
      model: "task-model",
      thinkingLevel: "high",
    });

    expect(settings).toEqual([expect.objectContaining({ model: "task-model", thinkingLevel: "high" })]);
  });

  it("resolves model and thinking level independently for each parallel task", async () => {
    const settings = await settingsResolvedForScout({
      tasks: [
        { agent: "scout", task: "0", thinkingLevel: "high" },
        { agent: "scout", task: "1", model: "task-model" },
        { agent: "scout", task: "2" },
      ],
    });

    expect(settings).toEqual([
      expect.objectContaining({ model: "agent-model", thinkingLevel: "high" }),
      expect.objectContaining({ model: "task-model", thinkingLevel: "low" }),
      expect.objectContaining({ model: "agent-model", thinkingLevel: "low" }),
    ]);
  });

  it("does not treat thinking as a thinkingLevel alias", async () => {
    const home = await homeWithAgents(["scout"]);
    answerRuns(() => completed("done"));
    const { tool, ctx } = await startedExtension(home);

    await callTool(tool, { agent: "scout", task: "Look", thinking: "high" }, ctx).catch(() => undefined);

    expect(resolvedSettings().every((settings) => settings.thinkingLevel !== "high")).toBe(true);
  });
});

describe("project agent trust", () => {
  async function callProjectAgent(overrides: Partial<ToolContext>, savedTrust = false) {
    const home = await delegationHome({ subagentExecution: "foreground" });
    await writeProjectAgent(home, "local");
    if (savedTrust) await saveProjectTrust(home, JSON.stringify({ [home.cwd]: true }));
    const { tool, ctx } = await startedExtension(home, toolContext(home.cwd, overrides));
    return callTool(tool, { agent: "local", task: "Look" }, ctx);
  }

  it("runs a project agent without asking when the user explicitly trusted the project", async () => {
    answerRuns(() => completed("done"));
    const confirm = vi.fn(async () => false);

    const result = await callProjectAgent({ hasUI: true, ui: { confirm }, isProjectTrusted: () => true }, true);

    expect(textOf(result)).toBe("done");
    expect(confirm).not.toHaveBeenCalled();
  });

  it("refuses a project agent of an implicitly trusted project when nobody can approve it", async () => {
    answerRuns(() => completed("done"));

    await expect(callProjectAgent({ hasUI: false, isProjectTrusted: () => true })).rejects.toThrow();

    expect(runAgent).not.toHaveBeenCalled();
  });

  it("runs a project agent of an implicitly trusted project once the user approves it", async () => {
    answerRuns(() => completed("done"));
    const confirm = vi.fn(async () => true);

    const result = await callProjectAgent({ hasUI: true, ui: { confirm }, isProjectTrusted: () => true });

    expect(confirm).toHaveBeenCalledOnce();
    expect(textOf(result)).toBe("done");
  });

  it("does not run a project agent the user declines", async () => {
    answerRuns(() => completed("done"));
    const confirm = vi.fn(async () => false);

    await expect(callProjectAgent({ hasUI: true, ui: { confirm }, isProjectTrusted: () => true })).rejects.toThrow();

    expect(runAgent).not.toHaveBeenCalled();
  });
});

describe("batch size limit", () => {
  const batch = (size: number) => ({
    tasks: Array.from({ length: size }, (_, index) => ({ agent: "scout", task: `t${index}` })),
  });

  it("rejects a batch over the configured size before starting any task", async () => {
    const home = await homeWithAgents(["scout"]);
    const runs = holdRuns();
    const tool = sessionTool(home, { maxConcurrency: 4, maxBatchSize: 3 });

    await expect(callTool(tool, batch(4), toolContext(home.cwd))).rejects.toThrow(/\b3\b/);
    await sleep(20);

    expect(runs).toHaveLength(0);
  });

  it("accepts a batch of exactly the configured size", async () => {
    const home = await homeWithAgents(["scout"]);
    answerRuns(() => completed("done"));
    const tool = sessionTool(home, { maxConcurrency: 4, maxBatchSize: 3 });

    const result = await callTool(tool, batch(3), toolContext(home.cwd));

    expect(JSON.parse(textOf(result))).toHaveLength(3);
  });

  it("reads the batch size limit from the user's settings", async () => {
    const home = await homeWithAgents(["scout"], { maxBatchSize: 2 });
    const runs = holdRuns();
    const { tool, ctx } = await startedExtension(home);

    await expect(callTool(tool, batch(3), ctx)).rejects.toThrow(/\b2\b/);

    expect(runs).toHaveLength(0);
  });
});

describe("session-wide concurrency", () => {
  it(
    "keeps overlapping calls to one limit and starts their tasks in submission order",
    { timeout: 60_000 },
    async () => {
      const home = await homeWithAgents(["scout"]);
      const runs = holdRuns();
      const tool = sessionTool(home, { maxConcurrency: 2, maxBatchSize: 8 });
      const ctx = toolContext(home.cwd);
      const tasks = (names: string[]) => ({ tasks: names.map(scout) });
      const cancel = new AbortController();
      const abort = () => cancel.abort();

      await withPendingWork(async (track) => {
        const firstCall = track(callTool(tool, tasks(["a0", "a1", "a2"]), ctx, cancel.signal), abort);
        await waitForStartedTasks(runs, 2);
        const onUpdate = vi.fn();
        const secondCall = track(callTool(tool, tasks(["b0", "b1"]), ctx, cancel.signal, onUpdate), abort);
        await vi.waitFor(() => expect(onUpdate).toHaveBeenCalled(), patient);
        expect(startedTasks(runs)).toEqual(["a0", "a1"]);

        const order = ["a0", "a1", "a2", "b0", "b1"];
        for (let index = 0; index < order.length; index++) {
          runs[index]?.finish(completed(`reply ${index}`));
          const refilledCount = index + 3;
          if (refilledCount <= order.length) {
            await waitForStartedTasks(runs, refilledCount);
            expect(runs.filter((run) => !run.finished)).toHaveLength(2);
          }
        }
        await Promise.all([firstCall, secondCall]);

        expect(startedTasks(runs)).toEqual(order);
      });
    },
  );

  it(
    "applies the concurrency limit from the user's settings to every call in the session",
    { timeout: 40_000 },
    async () => {
      const home = await homeWithAgents(["scout"], { maxConcurrency: 2 });
      const runs = holdRuns();
      const { tool, ctx } = await startedExtension(home);
      const cancel = new AbortController();
      const abort = () => cancel.abort();

      await withPendingWork(async (track) => {
        const tasks = ["p0", "p1", "p2"].map(scout);
        const batch = track(callTool(tool, { tasks }, ctx, cancel.signal), abort);
        await waitForStartedTasks(runs, 2);
        const onUpdate = vi.fn();
        const single = track(callTool(tool, { agent: "scout", task: "s0" }, ctx, cancel.signal, onUpdate), abort);
        await vi.waitFor(() => expect(onUpdate).toHaveBeenCalled(), patient);

        expect(startedTasks(runs)).toEqual(["p0", "p1"]);
        for (const run of runs) run.finish(completed("done"));
        await waitForStartedTasks(runs, 4);
        expect(startedTasks(runs)).toEqual(["p0", "p1", "p2", "s0"]);
        for (const run of runs.slice(2)) run.finish(completed("done"));
        await Promise.all([batch, single]);
      });
    },
  );
});

describe("parallel batch results", () => {
  async function callThreeAgentBatch(agentsOnDisk = ["alpha", "beta", "gamma"], signal?: AbortSignal) {
    const home = await homeWithAgents(agentsOnDisk);
    return callTool(
      sessionTool(home),
      {
        tasks: [
          { agent: "alpha", task: "first" },
          { agent: "beta", task: "second" },
          { agent: "gamma", task: "third" },
        ],
      },
      toolContext(home.cwd),
      signal,
    );
  }

  it(
    "returns a JSON array in input order with each reply verbatim when tasks finish out of order",
    { timeout: 20_000 },
    async () => {
      const runs = holdRuns();
      const cancel = new AbortController();

      await withPendingWork(async (track) => {
        const result = track(callThreeAgentBatch(undefined, cancel.signal), () => cancel.abort());
        await waitForStartedTasks(runs, 3);
        runs[2]?.finish(completed('{"verdict":"clean"}\n'));
        runs[0]?.finish(completed("  alpha reply\n"));
        runs[1]?.finish(completed("beta reply"));

        expect(JSON.parse(textOf(await result))).toEqual([
          { agent: "alpha", status: "completed", output: "  alpha reply\n" },
          { agent: "beta", status: "completed", output: "beta reply" },
          { agent: "gamma", status: "completed", output: '{"verdict":"clean"}\n' },
        ]);
      });
    },
  );

  it("reports a failed task by its error while the other results survive in order", async () => {
    answerRuns(({ task }) => (task === "second" ? failed("model exploded") : completed(`${task} reply`)));

    const entries = JSON.parse(textOf(await callThreeAgentBatch())) as Record<string, unknown>[];

    expect(entries).toHaveLength(3);
    expect(entries[0]).toEqual({ agent: "alpha", status: "completed", output: "first reply" });
    expect(entries[1]).toMatchObject({
      agent: "beta",
      status: "failed",
      error: expect.stringContaining("model exploded"),
    });
    expect(entries[1]).not.toHaveProperty("output");
    expect(entries[2]).toEqual({ agent: "gamma", status: "completed", output: "third reply" });
  });

  it("fails only the task naming an unknown agent and still runs the other tasks", async () => {
    answerRuns(({ task }) => completed(`${task} reply`));

    const result = await callThreeAgentBatch(["alpha", "gamma"]);

    expect(result.isError).not.toBe(true);
    expect(JSON.parse(textOf(result))).toEqual([
      { agent: "alpha", status: "completed", output: "first reply" },
      { agent: "beta", status: "failed", error: expect.stringContaining("beta") },
      { agent: "gamma", status: "completed", output: "third reply" },
    ]);
    expect(vi.mocked(runAgent).mock.calls.map(([options]) => options.task)).toEqual(["first", "third"]);
  });

  describe("size limits on the serialized array", () => {
    const BYTE_LIMIT = 50 * 1024;

    async function runBatch(tool: RegisteredTool, ctx: ToolContext, replies: string[]) {
      answerRuns(({ task }) => completed(replies[Number(task)] ?? ""));
      return callTool(tool, { tasks: replies.map((_, index) => ({ agent: "scout", task: String(index) })) }, ctx);
    }

    async function expectSizeLimitError(replies: string[]) {
      const home = await homeWithAgents(["scout"]);
      const result = await runBatch(sessionTool(home), toolContext(home.cwd), replies);
      const text = textOf(result);
      const details = JSON.stringify(result.details);

      expect(result.isError).toBe(true);
      expect(text).toMatch(/limit/i);
      expect(text.length).toBeLessThan(1000);
      expect(() => JSON.parse(text) as unknown).toThrow();
      for (const reply of replies) expect(details).toContain(JSON.stringify(reply).slice(1, -1));
    }

    it("accepts the largest array that fits the byte limit exactly and rejects one byte more", async () => {
      const home = await homeWithAgents(["scout"]);
      const tool = sessionTool(home);
      const ctx = toolContext(home.cwd);
      const attempt = async (size: number) => runBatch(tool, ctx, ["a".repeat(size), "b"]);

      let fits = 0;
      let overflows = BYTE_LIMIT + 1;
      while (overflows - fits > 1) {
        const middle = Math.floor((fits + overflows) / 2);
        if ((await attempt(middle)).isError === true) overflows = middle;
        else fits = middle;
      }
      const atLimit = await attempt(fits);
      const overLimit = await attempt(fits + 1);

      expect(Buffer.byteLength(textOf(atLimit))).toBe(BYTE_LIMIT);
      expect(JSON.parse(textOf(atLimit))).toEqual([
        { agent: "scout", status: "completed", output: "a".repeat(fits) },
        { agent: "scout", status: "completed", output: "b" },
      ]);
      expect(overLimit.isError).toBe(true);
      expect(textOf(overLimit)).toMatch(/limit/i);
    });

    it("counts bytes rather than characters", async () => {
      await expectSizeLimitError(["é".repeat(30_000)]);
    });

    it("rejects the batch when escaping pushes replies that individually fit over the limit", async () => {
      await expectSizeLimitError(['"'.repeat(20_000), '"'.repeat(20_000)]);
    });

    it("rejects the batch when only the JSON structure pushes replies totalling exactly the limit over it", async () => {
      const replies = Array.from({ length: 8 }, (_, index) => String(index).repeat(6400));

      await expectSizeLimitError(replies);
    });

    it("counts lines of the serialized array, not newlines inside the replies", async () => {
      const home = await homeWithAgents(["scout"]);
      const reply = "x\n".repeat(3000);

      const result = await runBatch(sessionTool(home), toolContext(home.cwd), [reply, "y"]);

      expect(result.isError).not.toBe(true);
      expect(JSON.parse(textOf(result))).toEqual([
        { agent: "scout", status: "completed", output: reply },
        { agent: "scout", status: "completed", output: "y" },
      ]);
    });
  });
});

describe("cancellation of outstanding work", () => {
  const settled = (call: Promise<unknown>) =>
    call.then(
      () => undefined,
      () => undefined,
    );

  it.each(["quit", "reload", "new", "resume", "fork"] as const)(
    "session %s cancels running work and never starts the queued tasks",
    { timeout: 30_000 },
    async (reason) => {
      const home = await homeWithAgents(["scout"], { maxConcurrency: 1 });
      const runs = holdRuns();
      const { tool, ctx, shutdown } = await startedExtension(home);
      const cancel = new AbortController();

      await withPendingWork(async (track) => {
        const tasks = ["t0", "t1", "t2"].map(scout);
        const call = track(callTool(tool, { tasks }, ctx, cancel.signal), () => cancel.abort());
        await waitForStartedTasks(runs, 1);
        await shutdown(reason, ctx);

        expect(runs[0]?.options.signal?.aborted).toBe(true);
        await call;
        expect(startedTasks(runs)).toEqual(["t0"]);
      });
    },
  );

  it("cancelling one call prevents only its own queued tasks from starting", { timeout: 40_000 }, async () => {
    const home = await homeWithAgents(["scout"]);
    const runs = holdRuns();
    const tool = sessionTool(home, { maxConcurrency: 1, maxBatchSize: 8 });
    const ctx = toolContext(home.cwd);
    const cancelFirst = new AbortController();
    const cancelSecond = new AbortController();

    await withPendingWork(async (track) => {
      const tasks = ["a0", "a1"].map(scout);
      const first = track(callTool(tool, { tasks }, ctx, cancelFirst.signal), () => cancelFirst.abort());
      await waitForStartedTasks(runs, 1);
      const onUpdate = vi.fn();
      const second = track(callTool(tool, { agent: "scout", task: "b0" }, ctx, cancelSecond.signal, onUpdate), () =>
        cancelSecond.abort(),
      );
      await vi.waitFor(() => expect(onUpdate).toHaveBeenCalled(), patient);
      cancelFirst.abort();

      await waitForStartedTasks(runs, 2);
      expect(startedTasks(runs)).toEqual(["a0", "b0"]);
      runs[1]?.finish(completed("b reply"));
      expect(textOf(await second)).toBe("b reply");
      await first;
      expect(startedTasks(runs)).toEqual(["a0", "b0"]);
      expect(runs[0]?.options.signal?.aborted).toBe(true);
    });
  });

  it("starts nothing for a call whose signal is already aborted", async () => {
    const home = await homeWithAgents(["scout"]);
    const runs = holdRuns();
    const tool = sessionTool(home);
    const aborted = new AbortController();
    aborted.abort();

    await settled(callTool(tool, { agent: "scout", task: "late" }, toolContext(home.cwd), aborted.signal));
    await sleep(20);

    expect(runs).toHaveLength(0);
  });
});
