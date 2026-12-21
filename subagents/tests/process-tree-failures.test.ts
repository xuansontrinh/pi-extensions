import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { terminateProcessTree } from "../src/process-tree.js";
import { makeTempDir } from "./support/temp-dir.js";

const detached = process.platform !== "win32";

afterEach(() => vi.unstubAllEnvs());

describe("terminateProcessTree edge cases", () => {
  it("resolves when the child exits while the process tree is being listed", async () => {
    const child = spawn(process.execPath, ["-e", ""], { detached, stdio: "ignore" });

    await expect(terminateProcessTree(child)).resolves.toBeUndefined();
    expect(child.exitCode ?? child.signalCode).not.toBeNull();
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
