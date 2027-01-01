import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, onTestFinished, vi } from "vitest";
import { runAgent, type Steer } from "../src/runner.js";
import { localReply, messageText } from "./support/local-pi.js";
import { CANCEL_LIMIT_MS, suiteTimeout } from "./support/ownership.js";
import { expectGone, readPid } from "./support/processes.js";
import { patient } from "./support/readiness.js";
import { runOptions } from "./support/run-agent.js";
import { setScopedEnv } from "./support/scoped-env.js";
import { realExtension, steeringModel } from "./support/steering.js";
import { within } from "./support/task-lifecycle.js";
import { makeTempDir, withPendingWork, writeFileIn } from "./support/temp-dir.js";

async function scriptedChild() {
  const dir = await makeTempDir();
  setScopedEnv("STEERING_FIXTURE_DIR", dir, onTestFinished);
  return {
    dir,
    pi: { command: process.execPath, args: [fileURLToPath(new URL("./fixtures/steering-rpc.mjs", import.meta.url))] },
  };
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
  const controller = new AbortController();
  const deadline = AbortSignal.timeout(CANCEL_LIMIT_MS);
  let ready!: (send: Steer) => void;
  const channel = new Promise<Steer>((resolve) => (ready = resolve));
  await withPendingWork(async (track) => {
    const final = track(
      runAgent(
        runOptions(child, {
          task: "target",
          onSteeringReady: ready,
          signal: AbortSignal.any([controller.signal, deadline]),
        }),
      ),
      () => controller.abort(),
    );
    const send = await within(channel, "the steering channel");
    const pid = await readPid(join(child.dir, "target.pid"));
    await expect(send("wait for cancellation")).rejects.toThrow(/did not acknowledge.*in time/i);
    await expect(send("Continue with the remaining checks.")).resolves.toBe("queued");
    controller.abort();
    await expect(final).resolves.toMatchObject({ status: "cancelled" });
    expect(deadline.aborted).toBe(false);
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
