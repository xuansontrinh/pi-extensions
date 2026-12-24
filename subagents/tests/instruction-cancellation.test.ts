import { readdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { backpressuredAgent, expectInputPipesReleased, observeInstructionPipes } from "./support/instruction-pipes.js";
import { isolateTempDir } from "./support/isolated-run.js";
import {
  expectCancelled,
  expectUnconfirmedCleanup,
  hangingAfter,
  ownershipPi,
  refuseTermination,
  suiteTimeout,
} from "./support/ownership.js";
import { expectGone, readPid } from "./support/processes.js";
import { startUntilReady } from "./support/run-agent.js";

vi.mock("node:child_process", { spy: true });

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

it.each(["confirmed", "unconfirmed"] as const)(
  "cancels while the child is not reading instructions, preserving output and usage with %s cleanup",
  suiteTimeout,
  async (cleanup) => {
    const standIn = await ownershipPi(
      cleanup === "confirmed" ? hangingAfter() : hangingAfter({ holder: { lingerMs: 1500, ignoreTerm: true } }),
    );
    if (cleanup === "unconfirmed") await refuseTermination(standIn);
    const scratch = await isolateTempDir();
    const { running, abort } = await startUntilReady(standIn, { agent: backpressuredAgent });
    const pid = await readPid(join(standIn.dir, "pi.pid"));
    const delivery = await observeInstructionPipes(
      basename(standIn.pi.args[0]!),
      scratch,
      backpressuredAgent.instructions,
      true,
    );

    const cancelledAt = performance.now();
    abort();
    const result = await running;

    expect(performance.now() - cancelledAt).toBeLessThanOrEqual(8_250);
    if (cleanup === "confirmed") {
      expectCancelled(result);
      expect(result.error).toBeUndefined();
    } else {
      expectUnconfirmedCleanup(result);
    }
    expectInputPipesReleased(delivery);
    await expectGone(pid);
    expect(await readdir(scratch)).toEqual([]);
  },
);
