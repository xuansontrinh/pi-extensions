import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnMarked } from "./marked-child.js";
import { killRecordedProcessesOnFinish, readPid } from "./processes.js";
import { makeTempDir } from "./temp-dir.js";

const fixture = fileURLToPath(new URL("../fixtures/spawn-tree.mjs", import.meta.url));

/** Starts a child that runs a shell with a long-running leaf; `--mixed-groups` adds a second, detached pair. */
export async function startTree(extraArgs: string[] = [], detached = process.platform !== "win32") {
  const dir = await makeTempDir();
  killRecordedProcessesOnFinish(dir, ["shell.pid", "leaf.pid", "detached/shell.pid", "detached/leaf.pid"]);
  const child = spawnMarked([fixture, dir, ...extraArgs], randomUUID(), detached);
  return { child, dir, shell: await readPid(join(dir, "shell.pid")), leaf: await readPid(join(dir, "leaf.pid")) };
}
