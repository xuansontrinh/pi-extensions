import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { trackOwnership } from "../src/process-ownership.js";
import { killRecordedProcessesOnFinish, readPid } from "./support/processes.js";
import { makeTempDir } from "./support/temp-dir.js";

const spawnTree = fileURLToPath(new URL("./fixtures/spawn-tree.mjs", import.meta.url));

async function startTree() {
  const dir = await makeTempDir();
  killRecordedProcessesOnFinish(dir);
  const child = spawn(process.execPath, [spawnTree, dir], { detached: process.platform !== "win32", stdio: "ignore" });
  return { child, leaf: await readPid(join(dir, "leaf.pid")) };
}

const stopped: ChildProcess[] = [];

afterEach(() => {
  for (const child of stopped.splice(0)) child.kill();
  vi.unstubAllEnvs();
});

describe("trackOwnership", () => {
  it("returns the child and the commands it started, in any process group", async () => {
    const { child, leaf } = await startTree();
    stopped.push(child);
    const owned = trackOwnership(child);

    const pids = await owned.refresh();
    owned.stop();

    expect(pids).toEqual(expect.arrayContaining([child.pid, leaf]));
    expect(owned.failure).toBeUndefined();
  });

  it("returns nothing for a child that exited and a process that is not its descendant", async () => {
    const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
    await once(child, "exit");
    const owned = trackOwnership(child);

    expect(await owned.refresh()).toEqual([]);
    owned.stop();
  });

  it("keeps a command whose parent exited once it has been seen", async () => {
    const { child, leaf } = await startTree();
    const owned = trackOwnership(child);
    await owned.refresh();
    child.kill("SIGKILL");
    await once(child, "exit");

    expect(await owned.refresh()).toContain(leaf);
    owned.stop();
  });

  it("reports the listing failure and no processes when the listing tool is unavailable", async () => {
    const { child } = await startTree();
    stopped.push(child);
    // Windows starts PowerShell by absolute path, so an empty PATH leaves it available.
    vi.stubEnv(process.platform === "win32" ? "SystemRoot" : "PATH", await makeTempDir());
    const owned = trackOwnership(child);

    expect(await owned.refresh()).toEqual([]);
    owned.stop();
    expect(owned.failure).toBeInstanceOf(Error);
  });
});
