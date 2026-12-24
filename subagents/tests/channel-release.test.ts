import { execFile } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, it, onTestFinished, vi } from "vitest";
import { powershellPath } from "../src/process-ownership.js";
import { expectUnconfirmedCleanup, hangingAfter, ownershipPi, startRun, suiteTimeout } from "./support/ownership.js";
import { readPid } from "./support/processes.js";

// Cleanup that stops the child only: a command it cannot find keeps the output channels open.
vi.mock("../src/process-tree.js", () => ({
  terminateProcessTree: async (child: import("node:child_process").ChildProcess) => {
    child.kill("SIGKILL");
    await once(child, "exit");
  },
}));

/**
 * A killed Windows process fails node's pid check as soon as it has an exit code, while it may still hold its working
 * directory. Only its process handle, which Windows signals after closing what the process held, proves the exit.
 */
async function stopAndAwaitExit(pids: number[]): Promise<void> {
  const script = `
$ErrorActionPreference = 'Stop'
$processes = Get-Process -Id ${pids.join(",")}
$processes | ForEach-Object { $_.Kill() }
$processes | ForEach-Object { if (-not $_.WaitForExit(10000)) { throw ('process {0} did not exit' -f $_.Id) } }`;
  await promisify(execFile)(powershellPath(), ["-NoProfile", "-NonInteractive", "-Command", script]);
}

describe("runAgent cancellation that releases held output channels", suiteTimeout, () => {
  it("returns failed with the cleanup warning, partial output and usage even though cleanup reported success", async () => {
    const standIn = await ownershipPi(hangingAfter({ holder: { hold: true, lingerMs: 0 } }));
    const run = await startRun(standIn);
    if (process.platform === "win32") {
      // The launcher is the run's child there, so stopping it leaves both of these running in the directory.
      const pids = await Promise.all([join(standIn.dir, "pi.pid"), standIn.leafPidFile].map(readPid));
      onTestFinished(() => stopAndAwaitExit(pids), suiteTimeout.timeout);
    }

    expectUnconfirmedCleanup(await run.cancel());
  });
});
