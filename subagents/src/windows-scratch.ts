import { until, within } from "./process-ownership.js";
import {
  checkAndRetireScratch,
  listScratchEntries,
  removeRetiredScratch,
  type ScratchEntry,
} from "./windows-scratch-steps.js";
import { compilerScratchArea } from "./windows-scratch-lease.js";

export { compilerScratchArea };

const RECOVERY_MS = 8000;
/** What one entry may take of it, so that a stalled one leaves time for the others. */
const ENTRY_MS = 3000;

/** Whether the entry is dealt with: it belongs to a live run, or its run is over and it is gone. */
async function reclaim({ path, kind }: ScratchEntry, recovery: AbortSignal): Promise<boolean> {
  if (kind === "link") return false;
  const { signal, release } = within(recovery, ENTRY_MS);
  try {
    const found = await until(checkAndRetireScratch(path, signal), signal);
    if (found.state === "retired") await until(removeRetiredScratch(found.directory, signal), signal);
    return found.state !== "unverified";
  } catch {
    return false;
  } finally {
    release();
  }
}

/**
 * Removes the compiler directories that runs left behind when their parent was killed. Counts the entries it reached
 * but could neither attribute to a live run nor remove, and an area it could not list.
 */
export async function reclaimCompilerScratch(): Promise<{ unverified: number }> {
  const { signal, release } = within(new AbortController().signal, RECOVERY_MS);
  const entries = listScratchEntries(compilerScratchArea(), signal)[Symbol.asyncIterator]();
  let unverified = 0;
  try {
    while (!signal.aborted) {
      const entry = await until(entries.next(), signal);
      if (entry.done) break;
      if (!(await reclaim(entry.value, signal))) unverified++;
    }
  } catch {
    if (!signal.aborted) unverified++;
  } finally {
    release();
    // Not awaited, because a stalled listing does not answer this either.
    entries.return?.(undefined).catch(() => {});
  }
  return { unverified };
}
