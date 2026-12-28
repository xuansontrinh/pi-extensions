import type { Stats } from "node:fs";
import { lstat, readdir, readFile, rm, writeFile } from "node:fs/promises";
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

/**
 * An empty file that takes the place of an expired session. A date alone could not tell this from a session that went
 * missing, because the retention can have changed since.
 */
export const expiryMarker = (session: string) => session.slice(0, -SESSION_SUFFIX.length) + ".expired";

async function readRecord(file: string) {
  const [, processes, completion] = RECORD.exec(await readFile(file, "utf8")) ?? [];
  if (!processes) throw new Error("not a record");
  const pids = processes.match(/\d+/g)!.map(Number);
  const completedAt = completion === undefined ? undefined : Number(completion);
  const isDate = !Number.isNaN(new Date(completedAt ?? 0).getTime());
  if (pids.some((pid) => pid > MAX_PID) || !isDate) throw new Error("not a record");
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
  const endedAt = completedAt ?? (sessionStats ?? recordStats).mtimeMs;
  return { pids, completedAt, endedAt, hasSession: sessionStats !== undefined };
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
  if (evidence.hasSession) {
    await writeFile(expiryMarker(session), "", { flag: "wx", mode: 0o600 }).catch((error: unknown) => {
      if (errorCode(error) !== "EEXIST") throw error;
    });
  }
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

  const cutoff = Date.now() - retentionDays * DAY_MS;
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
