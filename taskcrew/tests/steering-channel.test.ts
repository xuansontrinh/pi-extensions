import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, onTestFinished, vi } from "vitest";
import { runAgent, type RunOptions, type Steer } from "../src/runner.js";
import { gate } from "./support/display.js";
import { localReply, messageText } from "./support/local-pi.js";
import { CANCEL_LIMIT_MS, suiteTimeout } from "./support/ownership.js";
import { expectGone, readPid } from "./support/processes.js";
import { patient } from "./support/readiness.js";
import { runOptions } from "./support/run-agent.js";
import { setScopedEnv } from "./support/scoped-env.js";
import { realExtension, steeringModel } from "./support/steering.js";
import { within, type Track } from "./support/task-lifecycle.js";
import { makeTempDir, withPendingWork, writeFileIn } from "./support/temp-dir.js";

async function scriptedChild() {
  const dir = await makeTempDir();
  setScopedEnv("STEERING_FIXTURE_DIR", dir, onTestFinished);
  return {
    dir,
    pi: { command: process.execPath, args: [fileURLToPath(new URL("./fixtures/steering-rpc.mjs", import.meta.url))] },
  };
}

async function startSteeringRun(
  track: Track,
  child: Awaited<ReturnType<typeof scriptedChild>>,
  options: Pick<RunOptions, "task" | "onProgress">,
) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  const deadline = AbortSignal.timeout(CANCEL_LIMIT_MS);
  let ready!: (send: Steer) => void;
  const channel = new Promise<Steer>((resolve) => (ready = resolve));
  const final = track(
    runAgent(
      runOptions(child, {
        ...options,
        onSteeringReady: ready,
        signal: AbortSignal.any([controller.signal, deadline]),
      }),
    ),
    abort,
  );
  const send = await within(channel, "the steering channel");
  const pid = await readPid(join(child.dir, `${options.task}.pid`));
  return { send, final, pid, abort, deadline };
}

it("shuts down an RPC child that waits for EOF after settling", suiteTimeout, async () => {
  const child = await scriptedChild();
  const deadline = AbortSignal.timeout(CANCEL_LIMIT_MS);
  const result = await runAgent(runOptions(child, { task: "completed", signal: deadline }));
  expect(result).toMatchObject({ status: "completed", output: "Already completed." });
  expect(deadline.aborted).toBe(false);
  await expectGone(await readPid(join(child.dir, "completed.pid")));
});

it("times out an unacknowledged steer without closing the child's channel", suiteTimeout, async () => {
  const child = await scriptedChild();
  await withPendingWork(async (track) => {
    const { send, final, pid, abort, deadline } = await startSteeringRun(track, child, { task: "target" });
    await expect(send("wait for cancellation")).rejects.toThrow(/did not acknowledge.*in time/i);
    await expect(send("Continue with the remaining checks.")).resolves.toBe("queued");
    abort();
    await expect(final).resolves.toMatchObject({ status: "cancelled" });
    expect(deadline.aborted).toBe(false);
    await expectGone(pid);
  });
});

it("keeps a pending steering receipt after settlement and lets the child exit on EOF", suiteTimeout, async () => {
  const child = await scriptedChild();
  const reply = gate();
  await withPendingWork(async (track) => {
    const { send, final, pid, abort, deadline } = await startSteeringRun(track, child, {
      task: "late-ack",
      onProgress: ({ output }) => {
        if (output === "Review complete.") reply.open();
      },
    });
    const receipt = track(send("Check the freight totals too."), abort);
    await within(reply.opened, "the child's final reply before the steering receipt");
    await writeFileIn(child.dir, "release-ack", "");

    await expect(receipt).resolves.toBe("handled");
    await expect(within(final, "the child exiting naturally")).resolves.toMatchObject({
      status: "completed",
      output: "Review complete.",
    });
    expect(deadline.aborted).toBe(false);
    await expectGone(pid);
  });
});

it("aborts only the steering request made by the cancelled caller", suiteTimeout, async () => {
  const child = await scriptedChild();
  const caller = new AbortController();
  const reason = new Error("Caller cancelled");
  await withPendingWork(async (track) => {
    const { send, final, pid, abort } = await startSteeringRun(track, child, { task: "target" });
    const kept = track(send("queue concurrently"), abort);
    const rejected = track(expect(send("handle concurrently", caller.signal)).rejects.toBe(reason), () =>
      caller.abort(reason),
    );
    caller.abort(reason);

    await rejected;
    await expect(kept).resolves.toBe("queued");
    abort();
    await expect(within(final, "the cancelled child")).resolves.toMatchObject({ status: "cancelled" });
    await expectGone(pid);
  });
});

it("preserves multiline Unicode steering text in the next request of a real Pi child", suiteTimeout, async () => {
  const { dir, options, requests } = await steeringModel();
  const controller = new AbortController();
  const ready = vi.fn<(send: Steer) => void>();
  await withPendingWork(async (track) => {
    const final = track(
      runAgent({
        ...options,
        agent: { ...options.agent, instructions: "", extensions: [realExtension] },
        resolved: { ...options.resolved, tools: ["read"] },
        signal: controller.signal,
        onSteeringReady: ready,
      }),
      () => controller.abort(),
    );
    const pid = await readPid(join(dir, "steering-tool-started"));
    await vi.waitFor(() => expect(ready).toHaveBeenCalled(), patient);
    const [send] = ready.mock.lastCall!;
    const message = "Compare the two lines:\nentrée\u2028sortie\u2029total €";
    await expect(send(message)).resolves.toBe("queued");
    await writeFileIn(dir, "steering-tool-release", "");
    await expect(within(final, "the final reply")).resolves.toMatchObject({ status: "completed", output: localReply });
    expect(requests).toHaveLength(2);
    expect(messageText(requests[1]!, "user").at(-1)).toBe(message);
    await expectGone(pid);
  });
});
