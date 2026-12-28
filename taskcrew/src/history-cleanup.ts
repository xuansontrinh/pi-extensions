import type { Stats } from "node:fs";
import { lstat, readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { historyDirectory, RECORD_SUFFIX, secureStorage, SESSION_SUFFIX, type HistoryStoreOptions } from "./history.js";
import { errorCode } from "./process-ownership.js";
import { inspectProcess } from "./process-tree.js";
import { isRandomUUID } from "./windows-scratch-lease.js";

const DAY_MS = 24 * 60 * 60 * 1000;
/** Windows has the widest process IDs, of 32 bits. */
const MAX_PID = 2 ** 32 - 1;
/** The exact notes in the order in which the store writes them, because the files of others can hold similar data. */
const RECORD = /^((?:\{"pid":[1-9]\d*\}\n)+)(?:\{"completedAt":([1-9]\d*)\}\n)?$/;

/** The history of a task that ended before this time has expired. */
export const expiryCutoff = (retentionDays: number) => Date.now() - retentionDays * DAY_MS;

async function readRecord(file: string) {
  const [, processes, completion] = RECORD.exec(await readFile(file, "utf8")) ?? [];
  if (!processes) throw new Error("not a record");
  const pids = processes.match(/\d+/g)!.map(Number);
  const completedAt = completion === undefined ? undefined : Number(completion);
  if (pids.some((pid) => pid > MAX_PID) || !Number.isSafeInteger(completedAt ?? 0)) throw new Error("not a record");
  return { pids, completedAt };
}

const statsIfPresent = (path: string) =>
  lstat(path).catch((error: unknown): Stats | undefined => {
    if (errorCode(error) !== "ENOENT") throw error;
    return undefined;
  });

/** Rejects if it is not certain that the session is the extension's own, or when its task ended. */
async function readEvidence(session: string, record: string) {
  const recordStats = await lstat(record);
  const sessionStats = await statsIfPresent(session);
  if (!recordStats.isFile() || sessionStats?.isFile() === false) throw new Error("it was replaced");

  const { pids, completedAt } = await readRecord(record);
  return { pids, completedAt, endedAt: completedAt ?? (sessionStats ?? recordStats).mtimeMs };
}

async function removeIfEndedBefore(cutoff: number, path: string): Promise<void> {
  const session = path + SESSION_SUFFIX;
  const record = path + RECORD_SUFFIX;
  const evidence = await readEvidence(session, record);
  const { pids, completedAt, endedAt } = evidence;
  if (endedAt >= cutoff) return;
  if (completedAt === undefined) {
    // Only the parent is on record, so a child Pi that it could not note may still be running.
    if (pids.length === 1) return;
    // Another process can have the pid of one that has exited. The session then waits for a later startup.
    if (pids.some((pid) => inspectProcess(pid) !== "exited")) return;
  }
  // Until its exit, a process could still write to both files. A later startup judges what it wrote.
  if (!isDeepStrictEqual(await readEvidence(session, record), evidence)) return;
  // The record goes last, because it is what lets a later cleanup finish an interrupted removal.
  await rm(session, { force: true });
  await rm(record, { force: true });
}

/** Removes the saved sessions whose task ended more than `retentionDays` ago, and leaves all other files alone. */
export async function cleanupHistory({
  agentDir,
  retentionDays,
  problem,
  onWarning,
}: HistoryStoreOptions & { retentionDays: number }): Promise<void> {
  const directory = historyDirectory(agentDir);
  let names: string[];
  try {
    // Securing the storage would create it.
    if (!(await statsIfPresent(directory))) return;
    if (problem) throw new Error(problem);
    await secureStorage(agentDir);
    names = await readdir(directory);
  } catch (error) {
    onWarning(`TaskCrew: could not check for expired history: ${(error as Error).message}`);
    return;
  }

  const cutoff = expiryCutoff(retentionDays);
  let failures = 0;
  for (const name of names) {
    const id = name.slice(0, -RECORD_SUFFIX.length);
    if (!name.endsWith(RECORD_SUFFIX) || !isRandomUUID(id)) continue;
    try {
      await removeIfEndedBefore(cutoff, join(directory, id));
    } catch (error) {
      // Another Pi that starts at the same time can have removed it.
      if (errorCode(error) !== "ENOENT") failures++;
    }
  }
  if (failures > 0) onWarning(`TaskCrew: could not check or remove the history of ${failures} task(s).`);
}
