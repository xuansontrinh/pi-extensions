import { constants, existsSync } from "node:fs";
import { lstat, open, opendir, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { errorCode } from "./process-ownership.js";
import { LEASE_SUFFIX, leaseOf, leaseText, removeScratch } from "./windows-scratch-lease.js";

export interface ScratchEntry {
  path: string;
  kind: "directory" | "link";
}

export type ScratchState = { state: "active" } | { state: "unverified" } | { state: "retired"; directory: string };

/** libuv's UV_FS_O_EXLOCK, which Node does not name: Windows opens the file only if nobody else has it open. */
const EXCLUSIVE = 0x10000000;
const RETIRED = "retired\n";

/** Lists what could be a run's directory. An area that is itself a link is listed instead of its content. */
export async function* listScratchEntries(root: string, signal: AbortSignal): AsyncGenerator<ScratchEntry> {
  const area = await lstat(root).catch((error: Error) => {
    if (errorCode(error) !== "ENOENT") throw error;
  });
  if (!area) return;
  if (area.isSymbolicLink()) {
    yield { path: root, kind: "link" };
    return;
  }
  for await (const entry of await opendir(root)) {
    signal.throwIfAborted();
    const path = join(root, entry.name);
    if (entry.isSymbolicLink()) yield { path, kind: "link" };
    else if (entry.isDirectory()) yield { path, kind: "directory" };
    else if (path.endsWith(LEASE_SUFFIX)) {
      // An interrupted removal can leave only the lease.
      const directory = path.slice(0, -LEASE_SUFFIX.length);
      if (!existsSync(directory)) yield { path: directory, kind: "directory" };
    }
  }
}

/** Retires the directory of a run that is over. From then on nothing starts to use it, whoever removes it. */
export async function checkAndRetireScratch(directory: string, signal: AbortSignal): Promise<ScratchState> {
  let lease: FileHandle;
  try {
    lease = await open(leaseOf(directory), constants.O_RDWR | EXCLUSIVE);
  } catch (error) {
    // Without a directory, its run has just finished its own cleanup.
    return { state: errorCode(error) === "EBUSY" || !existsSync(directory) ? "active" : "unverified" };
  }
  try {
    // A runtime that ignores the flag opens the lease of a live run too.
    const second = await open(leaseOf(directory), "r").catch(() => undefined);
    await second?.close();
    if (second) return { state: "unverified" };

    const text = await lease.readFile("utf8");
    signal.throwIfAborted();
    if (text === leaseText(directory)) await lease.appendFile(RETIRED);
    else if (text !== leaseText(directory) + RETIRED) return { state: "unverified" };
    return { state: "retired", directory };
  } finally {
    await lease.close();
  }
}

export const removeRetiredScratch = (directory: string, signal: AbortSignal): Promise<void> =>
  removeScratch(directory, () => signal.throwIfAborted());
