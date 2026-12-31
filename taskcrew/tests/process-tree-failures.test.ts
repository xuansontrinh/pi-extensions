import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { terminateProcessTree } from "../src/process-tree.js";
import { suiteTimeout } from "./support/ownership.js";
import { stopOnFinish } from "./support/processes.js";
import { countScans } from "./support/scans.js";
import { makeTempDir } from "./support/temp-dir.js";
import { stubTerminationTool } from "./support/windows-cleanup.js";

const detached = process.platform !== "win32";

afterEach(() => vi.unstubAllEnvs());

describe("terminateProcessTree edge cases", () => {
  it.skipIf(!detached)("resolves when the child exits while the process tree is being listed", async () => {
    const child = stopOnFinish(spawn(process.execPath, ["-e", ""], { detached, stdio: "ignore" }));

    await expect(terminateProcessTree(child)).resolves.toBeUndefined();
    expect(child.exitCode ?? child.signalCode).not.toBeNull();
  });

  // Release the stand-in on exit rather than spending taskkill's deadline on a fixed delay.
  describe("when the child exits by itself before the termination tool finishes", suiteTimeout, () => {
    async function terminateExitingChild(outcome: "succeeds" | "fails") {
      const dir = await makeTempDir();
      const toolFinished = join(dir, "termination-finished");
      const childExited = join(dir, "child-exited");
      await stubTerminationTool(outcome, toolFinished, childExited);
      const child = stopOnFinish(spawn(process.execPath, ["-e", ""], { detached, stdio: "ignore" }));
      const exitedFirst = once(child, "exit").then(([code]) => {
        const first = !existsSync(toolFinished);
        writeFileSync(childExited, "");
        return code === 0 && first;
      });
      const [termination, exit] = await Promise.allSettled([terminateProcessTree(child), exitedFirst]);
      expect(exit).toEqual({ status: "fulfilled", value: true });
      expect(existsSync(toolFinished)).toBe(true);
      return termination;
    }

    it("resolves when the tool succeeds", async () => {
      expect(await terminateExitingChild("succeeds")).toEqual({ status: "fulfilled", value: undefined });
    });

    it("reports the failure when the tool fails", async () => {
      expect(await terminateExitingChild("fails")).toMatchObject({
        status: "rejected",
        reason: { message: expect.stringMatching(/\b(ps|taskkill)\b/) },
      });
    });
  });

  it.skipIf(!detached)("asks a child that leads no process group to stop before killing it", async () => {
    const child = stopOnFinish(spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" }));
    await once(child, "spawn");

    await terminateProcessTree(child);

    expect(child.signalCode).toBe("SIGTERM");
  });

  it.skipIf(!detached)("still ends the child and reports the failure when ps is unavailable", async () => {
    const child = stopOnFinish(
      spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { detached, stdio: "ignore" }),
    );
    await once(child, "spawn");
    vi.stubEnv("PATH", await makeTempDir());

    await expect(terminateProcessTree(child)).rejects.toThrow(/ps/);

    expect(child.exitCode ?? child.signalCode).not.toBeNull();
  });

  it.skipIf(!detached)("starts no process scans for a child that never started", async () => {
    const scans = await countScans();
    const child = spawn("pi-subagents-command-that-does-not-exist", { detached, stdio: "ignore" });
    child.on("error", () => undefined);

    await terminateProcessTree(child);
    expect(scans()).toBe(0);
    await delay(1000);

    expect(scans()).toBe(0);
  });
});
