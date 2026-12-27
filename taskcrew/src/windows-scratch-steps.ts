import { existsSync } from "node:fs";
import { lstat, open, opendir } from "node:fs/promises";
import { join } from "node:path";
import { errorCode } from "./process-ownership.js";
import { holdInPlace, holdLease, isRunDirectory, leaseOf, removeScratch, RETIRED } from "./windows-scratch-lease.js";

export interface ScratchEntry {
  path: string;
  kind: "directory" | "link";
}

export type ScratchState = { state: "active" } | { state: "unverified" } | { state: "retired"; directory: string };

/** Describes the entry itself, even if it is a link. */
const entryAt = (path: string) =>
  lstat(path).catch((error: Error) => {
    if (errorCode(error) !== "ENOENT") throw error;
  });

/**
 * Lists what could be a run's directory, and holds the area in place until the listing ends. An area that is itself a
 * link is listed instead of its content.
 */
export async function* listScratchEntries(root: string, signal: AbortSignal): AsyncGenerator<ScratchEntry> {
  if (!(await entryAt(root))) return;
  signal.throwIfAborted();
  const held = await holdInPlace(root, () => signal.throwIfAborted());
  if (!held) {
    yield { path: root, kind: "link" };
    return;
  }
  try {
    signal.throwIfAborted();
    for await (const entry of await opendir(root)) {
      signal.throwIfAborted();
      const path = join(root, entry.name);
      if (entry.isSymbolicLink()) yield { path, kind: "link" };
      else if (entry.isDirectory()) yield { path, kind: "directory" };
    }
  } finally {
    await held.file.close();
  }
}

/** Retires the directory of a run that is over. From then on nothing starts to use it, whoever removes it. */
export async function checkAndRetireScratch(directory: string, signal: AbortSignal): Promise<ScratchState> {
  if (!isRunDirectory(directory)) return { state: "unverified" };
  let held: Awaited<ReturnType<typeof holdLease>>;
  try {
    held = await holdLease(directory, () => signal.throwIfAborted());
  } catch (error) {
    signal.throwIfAborted();
    // Without a directory, its run has just finished its own cleanup.
    return { state: errorCode(error) === "EBUSY" || !existsSync(directory) ? "active" : "unverified" };
  }
  if (!held) return { state: "unverified" };
  try {
    // A runtime that ignores the flag opens the lease of a live run too.
    const second = await open(leaseOf(directory), "r").catch(() => undefined);
    await second?.close();
    if (second) return { state: "unverified" };

    signal.throwIfAborted();
    if (!held.isRetired) await held.lease.appendFile(RETIRED);
    return { state: "retired", directory };
  } finally {
    await held.lease.close();
  }
}

/** Checks the run again first, because its directory can have been replaced since it was retired. */
export async function removeRetiredScratch(directory: string, signal: AbortSignal): Promise<void> {
  const { state } = await checkAndRetireScratch(directory, signal);
  if (state === "retired") return removeScratch(directory, () => signal.throwIfAborted());
  // Another recovery can have removed it meanwhile.
  if (await entryAt(directory)) throw new Error(`the run is ${state}`);
}
