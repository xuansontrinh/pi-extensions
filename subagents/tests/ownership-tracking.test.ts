import { spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { stopOnFinish, track } from "./support/processes.js";
import { countScans } from "./support/scans.js";
import { startTree } from "./support/spawn-tree.js";
import { makeTempDir } from "./support/temp-dir.js";

afterEach(() => vi.unstubAllEnvs());

describe("trackOwnership", () => {
  it("returns the child and the commands it started, in any process group", async () => {
    const { child, leaf } = await startTree();
    const owned = track(child);

    const pids = await owned.refresh();

    expect(pids).toEqual(expect.arrayContaining([child.pid, leaf]));
    expect(owned.failure).toBeUndefined();
  });

  it("returns nothing for a child that exited and a process that is not its descendant", async () => {
    const child = stopOnFinish(spawn(process.execPath, ["-e", ""], { stdio: "ignore" }));
    await once(child, "exit");
    const owned = track(child);

    expect(await owned.refresh()).toEqual([]);
  });

  it("keeps a command whose parent exited once it has been seen", async () => {
    const { child, leaf } = await startTree();
    const owned = track(child);
    await owned.refresh();
    child.kill("SIGKILL");
    await once(child, "exit");

    expect(await owned.refresh()).toContain(leaf);
  });

  it("reports the listing failure and no processes when the listing tool is unavailable", async () => {
    const { child } = await startTree();
    // Windows starts PowerShell by absolute path, so an empty PATH leaves it available.
    vi.stubEnv(process.platform === "win32" ? "SystemRoot" : "PATH", await makeTempDir());
    const owned = track(child);

    expect(await owned.refresh()).toEqual([]);
    expect(owned.failure).toBeInstanceOf(Error);
  });

  it.skipIf(process.platform === "win32")("starts no process scans once teardown has stopped tracking", async () => {
    const scans = await countScans();
    const { child } = await startTree();
    // Runs once `track` has stopped tracking, but before the tree is stopped, which makes scans of its own.
    onTestFinished(async () => {
      const atStop = scans();
      await delay(1000);
      expect(scans()).toBe(atStop);
    });
    track(child);

    await vi.waitFor(() => expect(scans()).toBeGreaterThan(2), { timeout: 10_000 });
  });
});
