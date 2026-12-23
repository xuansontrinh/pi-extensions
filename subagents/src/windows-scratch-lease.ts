import { closeSync, constants, existsSync, mkdirSync, openSync, writeSync } from "node:fs";
import { lstat, open, readdir, rm, type FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";

/** libuv's UV_FS_O_EXLOCK, which Node does not name: Windows opens the file only if nobody else has it open. */
const EXCLUSIVE = 0x10000000;
/**
 * libuv's UV_FS_O_TEMPORARY, which Node does not name either: Windows deletes what was opened, not what its path leads
 * to by then, once it is closed. It keeps a directory that is not empty, without an error.
 */
const DELETE_ON_CLOSE = 0x40;

/** Holds, for every run, a directory for the files of PowerShell's compiler and in it the lease on that directory. */
export const compilerScratchArea = () =>
  join(process.env["LOCALAPPDATA"] || join(homedir(), "AppData", "Local"), "pi-subagents-compiler");

export const scratchDirectory = (marker: string) => join(compilerScratchArea(), marker);

/** Whether the name is one that `randomUUID` gives, as the runner does to every run. */
export const isRunDirectory = (directory: string) =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(basename(directory));

const LEASE = "lease";

export const leaseOf = (directory: string) => join(directory, LEASE);

/** What the lease of a run says until recovery retires it, by adding `RETIRED`. */
const leaseText = (directory: string) => `${basename(directory)}\n`;
export const RETIRED = "retired\n";

/**
 * A run's compiler directory. Everything that uses it keeps the lease open: the parent from here on, then the launcher,
 * the job helper and their compilers, which refuse a retired lease. So a lease that nobody holds proves that the run is
 * over, and stays proof once it is retired.
 */
export interface Scratch {
  directory: string;
  /** The parent's descriptor of the lease. */
  lease: number;
}

export function claimScratch(marker: string): Scratch {
  const directory = scratchDirectory(marker);
  mkdirSync(directory, { recursive: true });
  const lease = openSync(leaseOf(directory), "w");
  try {
    writeSync(lease, leaseText(directory));
  } catch (error) {
    closeSync(lease);
    throw error;
  }
  return { directory, lease };
}

/**
 * Opens the lease of a run that nobody uses any more. Until it is closed, Windows refuses to move or replace the
 * directory, because a file in it is open. Gives nothing if the directory or the lease is not the run's own.
 */
export async function holdLease(directory: string): Promise<{ lease: FileHandle; isRetired: boolean } | undefined> {
  const path = leaseOf(directory);
  // Opening a link would open what it leads to.
  if (!(await lstat(path)).isFile()) return;
  const lease = await open(path, constants.O_RDWR | EXCLUSIVE);
  let isRetired: boolean | undefined;
  try {
    // The path can have led elsewhere when it was opened, and a file with a second name can be somebody else's.
    const { ino, nlink } = await lease.stat({ bigint: true });
    if (nlink !== 1n || !(await lstat(directory)).isDirectory()) return;
    if ((await lstat(path, { bigint: true })).ino !== ino) return;

    const text = await lease.readFile("utf8");
    if (text === leaseText(directory)) isRetired = false;
    else if (text === leaseText(directory) + RETIRED) isRetired = true;
    else return;
    return { lease, isRetired };
  } finally {
    if (isRetired === undefined) await lease.close();
  }
}

/**
 * Removes the directory of a run that nobody uses any more, and nothing that takes its place meanwhile. Calls `mayStart`
 * before each removal, which throws once none may start.
 */
export async function removeScratch(directory: string, mayStart: () => void): Promise<void> {
  mayStart();
  if (!existsSync(directory)) return;
  const held = await holdLease(directory);
  if (!held) throw new Error("it is not certain to be the run's own");
  try {
    for (const name of await readdir(directory)) {
      // Last, because it is what lets recovery finish an interrupted removal.
      if (name === LEASE) continue;
      mayStart();
      await rm(join(directory, name), { recursive: true, force: true });
    }
    mayStart();
    // Opened before the lease is closed, so that one of the two holds the directory in place all the time.
    const opened = await open(directory, constants.O_RDONLY | DELETE_ON_CLOSE | EXCLUSIVE);
    try {
      await held.lease.close();
      mayStart();
      await rm(leaseOf(directory));
    } finally {
      await opened.close();
    }
  } finally {
    await held.lease.close();
  }
  if (existsSync(directory)) throw new Error("it is still there");
}
