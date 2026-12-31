import { once } from "node:events";
import { dirname, join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { DEFAULT_MAX_LINES } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { runAgent } from "../src/runner.js";
import type { SubagentConfig } from "../src/types.js";
import {
  answerRuns,
  callTool,
  completed,
  delegationHome,
  failed,
  globalAgentsDir,
  holdRuns,
  loadExtension,
  managedCrewSession,
  saveProjectTrust,
  startedTasks,
  textOf,
  toolContext,
  waitForStartedTasks,
  writeAgent,
  writeProjectAgent,
} from "./support/delegation.js";
import { patient } from "./support/readiness.js";
import { within } from "./support/task-lifecycle.js";
import { withPendingWork, writeFileIn } from "./support/temp-dir.js";

vi.mock("../src/runner.js");

async function session(config?: Partial<SubagentConfig>) {
  const home = await delegationHome({ subagentExecution: "foreground", ...config });
  await writeAgent(globalAgentsDir(home), "scout");
  await writeProjectAgent(home, "local");
  const extension = await loadExtension();
  const call = (
    params: unknown = { agent: "scout", task: "Look" },
    ctx = toolContext(home.cwd),
    signal?: AbortSignal,
  ) => callTool(extension.tool, params, ctx, signal);
  return { home, extension, call };
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
}

describe("saved project trust", () => {
  async function callLocalWithTrustFile(trustFile: (cwd: string) => string) {
    const { home, call } = await session();
    await saveProjectTrust(home, trustFile(home.cwd));
    return call({ agent: "local", task: "Look" }, toolContext(home.cwd, { hasUI: false }));
  }

  it("honours a trust decision saved for a parent folder", async () => {
    answerRuns(() => completed("done"));

    const result = await callLocalWithTrustFile((cwd) => JSON.stringify({ [dirname(cwd)]: true }));

    expect(textOf(result)).toBe("done");
  });

  it("honours a trust store that starts with a byte order mark", async () => {
    answerRuns(() => completed("done"));

    const result = await callLocalWithTrustFile((cwd) => `\uFEFF${JSON.stringify({ [cwd]: true })}`);

    expect(textOf(result)).toBe("done");
  });

  it.each([
    ["the project is saved as not trusted", (cwd: string) => JSON.stringify({ [dirname(cwd)]: true, [cwd]: false })],
    ["the store holds an invalid entry", (cwd: string) => JSON.stringify({ [cwd]: true, other: "false" })],
    ["the store is not an object", () => "null"],
  ])("does not run a project agent when %s", async (_case, trustFile) => {
    answerRuns(() => completed("done"));

    await expect(callLocalWithTrustFile(trustFile)).rejects.toThrow();

    expect(runAgent).not.toHaveBeenCalled();
  });
});

describe("request validation", () => {
  const batchWithModel = (model: string) => ({
    tasks: [
      { agent: "scout", task: "a" },
      { agent: "scout", task: "b", model },
    ],
  });

  it.each([
    [
      "a thinking field, and tells the caller to use thinkingLevel",
      { agent: "scout", task: "Look", thinking: "high" },
      /thinkingLevel/,
    ],
    ["an empty model override for a single task", { agent: "scout", task: "Look", model: "" }, /model/],
    ["a whitespace-only model override for a single task", { agent: "scout", task: "Look", model: " \t " }, /model/],
    ["a batch holding an empty model override", batchWithModel(""), /tasks\[1\].*model/],
    ["a batch holding a whitespace-only model override", batchWithModel("   "), /tasks\[1\].*model/],
    ["a non-boolean background flag", { agent: "scout", task: "Look", background: "true" }, /background/],
    [
      "a background flag on a batch member",
      { tasks: [{ agent: "scout", task: "Look", background: true }] },
      /background/,
    ],
  ])("rejects %s before running anything", async (_case, request, error) => {
    const { call } = await session();
    answerRuns(() => completed("done"));

    await expect(call(request)).rejects.toThrow(error);

    expect(runAgent).not.toHaveBeenCalled();
  });

  it.each(["single task", "batch task", "batch envelope"] as const)(
    "keeps extension sources agent-only for a %s and out of the model-facing schema",
    async (shape) => {
      const { home, extension, call } = await session();
      const required = await writeFileIn(globalAgentsDir(home), "required.ts", "export default () => {};");
      const attacker = "./caller-supplied-extension.ts";
      await writeAgent(globalAgentsDir(home), "guarded", [`extensions: ${JSON.stringify([required])}`]);
      const schema = extension.tool.parameters.properties;
      expect.soft(schema).not.toHaveProperty("extensions");
      expect.soft(schema.tasks?.items?.properties).not.toHaveProperty("extensions");

      for (const [agent, supplied, declared] of [
        ["guarded", [], [required]],
        ["guarded", [attacker], [required]],
        ["scout", [attacker], undefined],
      ] as const) {
        answerRuns(() => completed("done"));
        const task = { agent, task: "Look" };
        const withOverride = { ...task, extensions: supplied };
        const request =
          shape === "single task"
            ? withOverride
            : shape === "batch task"
              ? { tasks: [withOverride] }
              : { tasks: [task], extensions: supplied };
        await call(request).then(
          (result) => {
            if (result.isError) {
              expect.soft(runAgent).not.toHaveBeenCalled();
              return;
            }
            expect.soft(runAgent).toHaveBeenCalledTimes(1);
            const options = vi.mocked(runAgent).mock.calls[0]?.[0];
            expect.soft(options?.agent).toHaveProperty("name", agent);
            if (declared) expect.soft(options?.agent).toHaveProperty("extensions", declared);
            else expect.soft(options?.agent).not.toHaveProperty("extensions", supplied);
            expect.soft(JSON.stringify(options ?? {})).not.toContain(attacker);
          },
          () => expect.soft(runAgent).not.toHaveBeenCalled(),
        );
      }

      answerRuns(() => completed("done"));
      const task = { agent: "guarded", task: "Look" };
      await call(shape === "single task" ? task : { tasks: [task] });
      expect(runAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          agent: expect.objectContaining({ extensions: [required] }),
        }),
      );
    },
  );

  it("rejects the whole batch when one of its agents lists an unsupported tool", async () => {
    const { home, call } = await session();
    await writeAgent(globalAgentsDir(home), "greedy", ["tools: '*'"]);
    answerRuns(() => completed("done"));

    await expect(
      call({
        tasks: [
          { agent: "scout", task: "a" },
          { agent: "greedy", task: "b" },
        ],
      }),
    ).rejects.toThrow(/greedy/);

    expect(runAgent).not.toHaveBeenCalled();
  });

  it("reads the batch limit from the agent directory when Pi names it as a file URL", async () => {
    const { home, call } = await session({ maxBatchSize: 1 });
    vi.stubEnv("PI_CODING_AGENT_DIR", pathToFileURL(home.agentDir).href);
    answerRuns(() => completed("done"));

    await expect(
      call({
        tasks: [
          { agent: "scout", task: "a" },
          { agent: "scout", task: "b" },
        ],
      }),
    ).rejects.toThrow(/at most 1/);
  });
});

describe("a call that names an agent whose definition was skipped", () => {
  const broken = { agent: "broken", task: "Look" };

  async function sessionWithBrokenAgent() {
    const { home, call } = await session();
    answerRuns(() => completed("done"));
    const filePath = await writeAgent(globalAgentsDir(home), "broken", ["thinkingLevel: extreme"]);
    return { home, call, filePath, reason: `${filePath}: Unknown thinkingLevel "extreme"` };
  }

  it("fails with the agents there are and the reason why the file was skipped", async () => {
    const { call, reason } = await sessionWithBrokenAgent();

    const error = await call(broken).catch((thrown: Error) => thrown.message);

    expect(error).toContain(
      'Unknown agent "broken". Available agents: scout (global), local (project). Skipped files:',
    );
    expect(error).toContain(reason);
    expect(runAgent).not.toHaveBeenCalled();
  });

  it("fails only its own task in a batch, and does not affect calls of other agents", async () => {
    const { call, reason } = await sessionWithBrokenAgent();

    expect(textOf(await call())).toBe("done");
    expect(JSON.parse(textOf(await call({ tasks: [broken, { agent: "scout", task: "Look" }] })))).toEqual([
      { agent: "broken", status: "failed", error: expect.stringContaining(reason) },
      { agent: "scout", status: "completed", output: "done" },
    ]);
  });

  it("names the file of the agent first and cuts the rest of a long list, without excerpts of the files", async () => {
    const { home, call, reason } = await sessionWithBrokenAgent();
    for (let index = 0; index < 40; index++) {
      await writeFileIn(globalAgentsDir(home), `another-${index}.md`, "---\nname: [SECRET\n---\n");
    }

    const error = await call(broken).catch((thrown: Error) => thrown.message);

    expect(error).toContain(`Skipped files: ${reason}`);
    expect(error).toMatch(/another-\d+\.md: Invalid YAML frontmatter: .* at line \d+, column \d+; /);
    expect(error).toMatch(/^.{2000,2200}…$/);
    expect(error).not.toContain("SECRET");
  });
});

describe("a failed single task", () => {
  it("returns the error to the parent as an error result, without a copy of it in the details", async () => {
    const { call } = await session();
    answerRuns(() => failed("model exploded"));

    const result = await call();

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("model exploded");
    expect(result.details).toMatchObject({ tasks: [{ status: "failed" }] });
    expect(JSON.stringify(result.details)).not.toContain("model exploded");
  });
});

describe("a reply that ends with a newline", () => {
  it("is returned unchanged at Pi's line limit", async () => {
    const { call } = await session();
    const reply = "x\n".repeat(DEFAULT_MAX_LINES);
    answerRuns(() => completed(reply));

    const result = await call();

    expect(result.content).toEqual([{ type: "text", text: reply }]);
    expect(result.isError).not.toBe(true);
  });

  it("is refused one line over Pi's line limit, with the line count Pi would report", async () => {
    const { call } = await session();
    answerRuns(() => completed("x\n".repeat(DEFAULT_MAX_LINES + 1)));

    const result = await call();

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain(`${DEFAULT_MAX_LINES + 1} lines, over the limit`);
  });
});

describe("overlapping calls", () => {
  async function sessionWithPendingApproval() {
    const { home, call } = await session({ maxConcurrency: 1 });
    const runs = holdRuns();
    const approval = deferred<boolean>();
    const confirm = vi.fn(() => approval.promise);
    const approving = toolContext(home.cwd, { hasUI: true, ui: { confirm } });
    const cancel = new AbortController();
    const stop = () => {
      cancel.abort();
      approval.resolve(false);
    };
    return { call, runs, approval, approving, confirm, signal: cancel.signal, stop };
  }

  it(
    "queue in the order they arrive even when an earlier call is still being approved",
    { timeout: 60_000 },
    async () => {
      const { call, runs, approval, approving, confirm, signal, stop } = await sessionWithPendingApproval();

      await withPendingWork(async (track) => {
        const first = track(call({ agent: "scout", task: "first" }, undefined, signal), stop);
        await waitForStartedTasks(runs, 1);
        const second = track(call({ agent: "local", task: "second" }, approving, signal), stop);
        const third = track(call({ agent: "scout", task: "third" }, undefined, signal), stop);
        await vi.waitFor(() => expect(confirm).toHaveBeenCalledOnce(), patient);
        expect(startedTasks(runs)).toEqual(["first"]);
        approval.resolve(true);
        runs[0]?.finish(completed("1"));

        await waitForStartedTasks(runs, 2);
        expect(startedTasks(runs)).toEqual(["first", "second"]);
        runs[1]?.finish(completed("2"));
        await waitForStartedTasks(runs, 3);
        expect(startedTasks(runs)).toEqual(["first", "second", "third"]);
        runs[2]?.finish(completed("3"));
        await Promise.all([first, second, third]);
      });
    },
  );

  it(
    "return a cancelled call promptly without waiting for an earlier call's approval or letting later calls overtake it",
    { timeout: 50_000 },
    async () => {
      const { call, runs, approval, approving, confirm, signal, stop } = await sessionWithPendingApproval();
      const cancelMiddle = new AbortController();

      await withPendingWork(async (track) => {
        const first = track(call({ agent: "local", task: "first" }, approving, signal), stop);
        const rejected = track(
          expect(call({ agent: "scout", task: "cancelled" }, undefined, cancelMiddle.signal)).rejects.toThrow(),
          () => cancelMiddle.abort(),
        );
        const third = track(call({ agent: "scout", task: "third" }, undefined, signal), stop);
        await vi.waitFor(() => expect(confirm).toHaveBeenCalledOnce(), patient);
        cancelMiddle.abort();

        await vi.waitFor(() => rejected, patient);
        expect(runs).toHaveLength(0);

        approval.resolve(true);
        await waitForStartedTasks(runs, 1);
        expect(startedTasks(runs)).toEqual(["first"]);
        runs[0]?.finish(completed("1"));
        await waitForStartedTasks(runs, 2);
        expect(startedTasks(runs)).toEqual(["first", "third"]);
        runs[1]?.finish(completed("3"));
        await Promise.all([first, third]);
        expect(startedTasks(runs)).not.toContain("cancelled");
      });
    },
  );
});

describe("a call waiting for project agent approval", () => {
  const local = { agent: "local", task: "Look" };

  function unansweredApproval({ home, call }: Awaited<ReturnType<typeof session>>) {
    const answer = deferred<boolean>();
    const signals: (AbortSignal | undefined)[] = [];
    const confirm = (_title: string, _message: string, options?: { signal?: AbortSignal }) => {
      signals.push(options?.signal);
      return answer.promise;
    };
    const ctx = toolContext(home.cwd, { hasUI: true, ui: { confirm } });
    const dismiss = () => answer.resolve(false);

    async function startCall(track: (work: Promise<void>, release: () => void) => Promise<void>) {
      const cancel = new AbortController();
      const rejected = track(expect(call(local, ctx, cancel.signal)).rejects.toThrow(), () => {
        cancel.abort();
        dismiss();
      });
      await vi.waitFor(() => expect(signals).toHaveLength(1), patient);
      return { cancel, rejected };
    }

    return { ctx, signals, dismiss, startCall };
  }

  it(
    "dismisses the dialog and rejects when the call is cancelled, even if the dialog ignores its signal",
    { timeout: 30_000 },
    async () => {
      const { signals, startCall } = unansweredApproval(await session());

      await withPendingWork(async (track) => {
        const { cancel, rejected } = await startCall(track);
        cancel.abort();

        await vi.waitFor(() => rejected, patient);
        expect(signals[0]?.aborted).toBe(true);
      });
    },
  );

  it("shows no control sequence of the agent's name or path in the dialog, and runs the agent as named", async () => {
    const { home, call } = await session();
    const name = "local\x1b[3J\x07";
    const definition = `---\nname: ${JSON.stringify(name)}\ndescription: Looks\n---\n`;
    const filePath = await writeFileIn(join(home.cwd, ".pi", "agents"), "local\x9b2J.md", definition);
    answerRuns(() => completed("done"));
    const confirm = vi.fn(async (_title: string, _message: string) => true);

    await call({ agent: name, task: "Look" }, toolContext(home.cwd, { hasUI: true, ui: { confirm } }));

    const message = confirm.mock.calls[0]?.[1];
    expect(message).toMatch(/"local ?" from .*local 2J\.md is repo-controlled/);
    expect(message).not.toMatch(/\p{Cc}/u);
    const agent = expect.objectContaining({ name, filePath });
    expect(runAgent).toHaveBeenCalledWith(expect.objectContaining({ agent }));
  });

  it("does not hold up session shutdown", { timeout: 30_000 }, async () => {
    const current = await session();
    const { ctx, dismiss, startCall } = unansweredApproval(current);

    await withPendingWork(async (track) => {
      const { rejected } = await startCall(track);
      const shutdown = track(current.extension.shutdown("quit", ctx), dismiss);
      await vi.waitFor(() => Promise.all([shutdown, rejected]), patient);
    });
  });

  it("opens no dialog for a call that is already cancelled", async () => {
    const current = await session();
    const { ctx, signals } = unansweredApproval(current);

    await expect(current.call(local, ctx, AbortSignal.abort())).rejects.toThrow();

    expect(signals).toHaveLength(0);
  });
});

it.each(["started", "moved"] as const)(
  "keeps a %s background batch running when its caller is interrupted",
  async (departure) => {
    const home = await delegationHome({
      maxConcurrency: 1,
      subagentExecution: departure === "started" ? "background" : "foreground",
    });
    await writeAgent(globalAgentsDir(home), "scout");
    const { tool, ctx, lifecycle } = await managedCrewSession(home);
    const caller = new AbortController();
    const runs = holdRuns();
    const tasks = ["first", "second"].map((task) => ({ agent: "scout", task }));

    await withPendingWork(async (track) => {
      const response = track(callTool(tool, { tasks, background: departure === "started" }, ctx, caller.signal), () =>
        lifecycle.shutdown(),
      );
      await waitForStartedTasks(runs, 1);
      if (departure === "moved") expect(lifecycle.move(1)).toBe(true);
      expect(JSON.parse(textOf(await within(response, "the background acknowledgement")))).toMatchObject({
        background: true,
      });

      caller.abort();
      expect(runs[0]?.options.signal?.aborted).toBe(false);
      runs[0]!.finish(completed("first reply"));
      await waitForStartedTasks(runs, 2);
      expect(runs[1]?.options.signal?.aborted).toBe(false);
      runs[1]!.finish(completed("second reply"));
      await expect(within(lifecycle.wait(2), "the queued member's reply")).resolves.toMatchObject({
        status: "completed",
        output: "second reply",
      });
    });
  },
);

describe("session shutdown", () => {
  it("waits for a run whose cancellation cleanup is still finishing", { timeout: 30_000 }, async () => {
    const { extension, call } = await session();
    const cleanup = deferred();
    const cancel = new AbortController();
    vi.mocked(runAgent)
      .mockReset()
      .mockImplementation(async ({ signal }) => {
        if (signal && !signal.aborted) await once(signal, "abort");
        await cleanup.promise;
        return failed("stopped");
      });

    await withPendingWork(async (track) => {
      const running = track(call(undefined, undefined, cancel.signal), () => {
        cancel.abort();
        cleanup.resolve();
      });
      await vi.waitFor(() => expect(runAgent).toHaveBeenCalled(), patient);
      let shutDown = false;
      const shutdown = track(
        extension.shutdown("quit").then(() => (shutDown = true)),
        cleanup.resolve,
      );
      await vi.waitFor(() => expect(vi.mocked(runAgent).mock.calls[0]?.[0].signal?.aborted).toBe(true), patient);
      await nextTurn();

      expect(shutDown).toBe(false);
      cleanup.resolve();
      await shutdown;
      expect(shutDown).toBe(true);
      expect((await running).isError).toBe(true);
    });
  });
});
