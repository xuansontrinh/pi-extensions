import { closeSync, mkdirSync, openSync, writeSync } from "node:fs";
import { rm } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";

/** Holds, for every run, a directory for the files of PowerShell's compiler and beside it the lease on that directory. */
export const compilerScratchArea = () =>
  join(process.env["LOCALAPPDATA"] || join(homedir(), "AppData", "Local"), "pi-subagents-compiler");

export const scratchDirectory = (marker: string) => join(compilerScratchArea(), marker);

export const LEASE_SUFFIX = ".lease";

export const leaseOf = (directory: string) => `${directory}${LEASE_SUFFIX}`;

/** What the lease of a run says until recovery retires it. */
export const leaseText = (directory: string) => `${basename(directory)}\n`;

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
  mkdirSync(compilerScratchArea(), { recursive: true });
  // Before the directory, which recovery could not tell from an unknown one without it.
  const lease = openSync(leaseOf(directory), "w");
  try {
    writeSync(lease, leaseText(directory));
    mkdirSync(directory, { recursive: true });
  } catch (error) {
    closeSync(lease);
    throw error;
  }
  return { directory, lease };
}

/**
 * Calls `mayStart` before each removal, which throws once none may start. The lease goes last, because it is what
 * lets recovery finish an interrupted removal.
 */
export async function removeScratch(directory: string, mayStart: () => void): Promise<void> {
  for (const path of [directory, leaseOf(directory)]) {
    mayStart();
    await rm(path, { recursive: true, force: true });
  }
}
