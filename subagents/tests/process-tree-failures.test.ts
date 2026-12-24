import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { terminateProcessTree } from "../src/process-tree.js";
import { suiteTimeout } from "./support/ownership.js";
import { makeTempDir } from "./support/temp-dir.js";
import { stubTerminationTool } from "./support/windows-cleanup.js";

const detached = process.platform !== "win32";

afterEach(() => vi.unstubAllEnvs());

describe("terminateProcessTree edge cases", () => {
  it.skipIf(!detached)("resolves when the child exits while the process tree is being listed", async () => {
    const child = spawn(process.execPath, ["-e", ""], { detached, stdio: "ignore" });

    await expect(terminateProcessTree(child)).resolves.toBeUndefined();
    expect(child.exitCode ?? child.signalCode).not.toBeNull();
  });

  // The real taskkill can fail with code 255 when the child is just exiting, so a slow stand-in fixes the order.
  describe("when the child exits by itself before the termination tool finishes", suiteTimeout, () => {
    async function terminateExitingChild(outcome: "succeeds" | "fails") {
      const toolFinished = join(await makeTempDir(), "termination-finished");
      await stubTerminationTool(outcome, toolFinished);
      const child = spawn(process.execPath, ["-e", ""], { detached, stdio: "ignore" });
      const exitedFirst = once(child, "exit").then(() => !existsSync(toolFinished));
      const [termination] = await Promise.allSettled([terminateProcessTree(child)]);
      expect(await exitedFirst).toBe(true);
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
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
    await once(child, "spawn");

    await terminateProcessTree(child);

    expect(child.signalCode).toBe("SIGTERM");
  });

  it.skipIf(!detached)("still ends the child and reports the failure when ps is unavailable", async () => {
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { detached, stdio: "ignore" });
    await once(child, "spawn");
    vi.stubEnv("PATH", await makeTempDir());

    await expect(terminateProcessTree(child)).rejects.toThrow(/ps/);

    expect(child.exitCode ?? child.signalCode).not.toBeNull();
  });

  it.skipIf(!detached)("starts no process scans for a child that never started", async () => {
    const bin = await makeTempDir();
    const log = join(bin, "ps.log");
    await writeFile(join(bin, "ps"), `#!/bin/sh\necho scan >> "${log}"\n`, { mode: 0o755 });
    vi.stubEnv("PATH", `${bin}${delimiter}${process.env.PATH}`);
    const child = spawn("pi-subagents-command-that-does-not-exist", { detached, stdio: "ignore" });
    child.on("error", () => undefined);
    const scans = async () => (await readFile(log, "utf8").catch(() => "")).split("\n").length;

    await terminateProcessTree(child);
    const atReturn = await scans();
    await delay(1000);

    expect(await scans()).toBe(atReturn);
  });
});
