import { once } from "node:events";
import { describe, it, vi } from "vitest";
import { expectUnconfirmedCleanup, hangingAfter, ownershipPi, startRun, suiteTimeout } from "./support/ownership.js";

// Cleanup that stops the child only: a command it cannot find keeps the output channels open.
vi.mock("../src/process-tree.js", () => ({
  terminateProcessTree: async (child: import("node:child_process").ChildProcess) => {
    child.kill("SIGKILL");
    await once(child, "exit");
  },
}));

describe("runAgent cancellation that releases held output channels", suiteTimeout, () => {
  it("returns failed with the cleanup warning, partial output and usage even though cleanup reported success", async () => {
    const standIn = await ownershipPi(hangingAfter({ holder: { hold: true, lingerMs: 0 } }));
    const run = await startRun(standIn);

    expectUnconfirmedCleanup(await run.cancel());
  });
});
