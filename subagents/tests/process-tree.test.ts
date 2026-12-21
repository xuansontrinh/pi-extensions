import { spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { terminateProcessTree } from "../src/process-tree.js";
import { expectGone, killRecordedProcessesOnFinish, readPid } from "./support/processes.js";
import { makeTempDir } from "./support/temp-dir.js";

const spawnTree = fileURLToPath(new URL("./fixtures/spawn-tree.mjs", import.meta.url));

async function startTree(extraArgs: string[]) {
  const dir = await makeTempDir();
  killRecordedProcessesOnFinish(dir);
  const child = spawn(process.execPath, [spawnTree, dir, ...extraArgs], {
    detached: process.platform !== "win32",
    stdio: "ignore",
  });
  return { child, shell: await readPid(join(dir, "shell.pid")), leaf: await readPid(join(dir, "leaf.pid")) };
}

describe("terminateProcessTree", () => {
  it.each([
    ["in its own process group", []],
    ["in the same process group", ["--same-group"]],
  ])("ends the child and a shell command running %s", async (_name, extraArgs) => {
    const { child, shell, leaf } = await startTree(extraArgs);
    const exited = once(child, "exit");

    await terminateProcessTree(child);

    await exited;
    await expectGone(shell);
    await expectGone(leaf);
  });

  it("resolves for a child that has already exited", async () => {
    const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
    await once(child, "exit");

    await expect(terminateProcessTree(child)).resolves.toBeUndefined();
  });
});
