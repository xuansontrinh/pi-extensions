import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import {
  BUDGET_MS,
  errorCode,
  isRunning,
  TOOL_TIMEOUT,
  trackOwnership,
  until,
  within,
  type Ownership,
} from "./process-ownership.js";

const GRACE_MS = 3000;
const CONFIRM_MS = 3000;
const INSPECTION_MS = 2000;
/** What taskkill may take of it, so that the job still has time to end what remains. */
const TASKKILL_MS = 2500;
const POLL_MS = 20;
/** taskkill's exit code for a process that no longer exists. */
const TASKKILL_NOT_FOUND = 128;

/** Only a missing process proves an exit; any other inspection error leaves the process presumed running. */
function isRunningProcess(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (error) {
    return errorCode(error) !== "ESRCH";
  }
  if (process.platform !== "linux") return true;
  try {
    // A zombie still answers signal 0 but has already exited.
    return !/^\d+ \(.*\) Z/.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch (error) {
    return errorCode(error) !== "ENOENT";
  }
}

async function taskkill(pid: number, deadline: AbortSignal): Promise<Error | undefined> {
  const slice = within(deadline, TASKKILL_MS);
  try {
    const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
      signal: slice.signal,
      ...TOOL_TIMEOUT,
    });
    const [code] = await until(once(killer, "close"), slice.signal);
    return code === 0 || code === TASKKILL_NOT_FOUND ? undefined : new Error(`taskkill exited with code ${code}`);
  } catch (error) {
    return slice.signal.aborted && !deadline.aborted
      ? new Error(`could not confirm that taskkill finished within ${TASKKILL_MS} ms`)
      : (error as Error);
  } finally {
    slice.release();
  }
}

/** The job is the fallback: it needs neither a working taskkill nor a process listing, only a responsive helper. */
async function terminateWindows(child: ChildProcess, owned: Ownership, signal: AbortSignal): Promise<void> {
  const failures: Error[] = [];
  const unresponsive = owned.probeJob(signal).then(
    () => undefined,
    (error: Error) => error,
  );
  if (child.pid !== undefined && isRunning(child)) {
    const failure = await taskkill(child.pid, signal);
    if (failure) {
      failures.push(failure);
      if (isRunning(child) && !signal.aborted) child.kill();
    }
  }
  const refusal = await unresponsive;
  if (refusal) failures.push(refusal);
  else await owned.terminateJob(signal).catch((error: Error) => failures.push(error));
  if (failures.length > 0) throw new Error(failures.map((failure) => failure.message).join("; "));
}

async function startedNewProcess(owned: Ownership, signal: AbortSignal): Promise<boolean> {
  const before = new Set(owned.recorded);
  await owned.refresh(signal);
  return owned.recorded.some((pid) => !before.has(pid));
}

async function waitForExit(exited: Promise<void>, ms: number, signal: AbortSignal): Promise<void> {
  const timer = new AbortController();
  await until(Promise.race([exited, delay(ms, undefined, { signal: timer.signal })]), signal).finally(() =>
    timer.abort(),
  );
}

// The child leads its own process group (spawned detached), so a group signal reaches the descendants that
// stay in it. A command in its own group (as pi launches Bash) is invisible to that signal, so ownership
// supplies the processes.
async function terminateUnix(
  child: ChildProcess,
  pid: number,
  alive: boolean,
  exited: Promise<void>,
  owned: Ownership,
  signal: AbortSignal,
): Promise<void> {
  let signalFailure: Error | undefined;
  const send = (target: number, name: NodeJS.Signals): boolean => {
    if (signal.aborted) return false;
    try {
      return process.kill(target, name);
    } catch (error) {
      if (errorCode(error) !== "ESRCH") signalFailure ??= error as Error;
      return false;
    }
  };
  const signalGroup = (name: NodeJS.Signals) => alive && send(-pid, name);
  const signalAll = (name: NodeJS.Signals, targets: number[]) => targets.forEach((target) => send(target, name));

  // Listed before anything is signalled: once the child exits, its descendants no longer link to it. A listing that
  // stalls must not keep the child from being signalled, though.
  const inspection = within(signal, INSPECTION_MS);
  let found: number[] = [];
  try {
    found = await owned.refresh(inspection.signal);
  } catch {
    signal.throwIfAborted();
  } finally {
    inspection.release();
  }
  // Pi abandons its orderly shutdown on a second SIGTERM, so a child that the group signal reached gets no other.
  const reached = signalGroup("SIGTERM");
  signalAll("SIGTERM", reached ? found.filter((target) => target !== pid) : found);
  await waitForExit(exited, GRACE_MS, signal);

  // Descendants that ignore SIGTERM, or start during shutdown, outlive the child. Cleanup is only confirmed
  // once every recorded process has exited and a listing made after that finds no new one.
  const confirmBy = Date.now() + CONFIRM_MS;
  for (;;) {
    signalGroup("SIGKILL");
    signalAll("SIGKILL", await owned.refresh(signal));
    const running = owned.recorded.filter(isRunningProcess);
    if (running.length === 0 && !isRunning(child) && !(await startedNewProcess(owned, signal))) break;
    if (Date.now() >= confirmBy) {
      const unsettled = running.join(", ") || (isRunning(child) ? `${pid}` : "started during cleanup");
      const refused = signalFailure ? `; signalling failed: ${signalFailure.message}` : "";
      throw new Error(`could not confirm that processes ${unsettled} stopped after SIGKILL${refused}`);
    }
    await delay(POLL_MS, undefined, { signal });
  }
  const failure = signalFailure ?? owned.failure;
  if (failure) throw failure;
}

export async function terminateProcessTree(child: ChildProcess, marker?: string, ownership?: Ownership): Promise<void> {
  const { pid } = child;
  if (pid === undefined) {
    ownership?.stop();
    return;
  }
  const owned = ownership ?? trackOwnership(child, marker);

  // Listening before any await: the child can exit while the tree is still being enumerated.
  const alive = isRunning(child);
  const exited = alive ? new Promise<void>((resolve) => child.once("exit", () => resolve())) : Promise.resolve();
  // Whatever is still outstanding when the deadline passes, or when this returns, is aborted and starts nothing more.
  const deadline = new AbortController();
  const budget = setTimeout(
    () => deadline.abort(new Error(`could not confirm that processes stopped within ${BUDGET_MS} ms`)),
    BUDGET_MS,
  );
  try {
    await until(
      process.platform === "win32"
        ? terminateWindows(child, owned, deadline.signal)
        : terminateUnix(child, pid, alive, exited, owned, deadline.signal),
      deadline.signal,
    );
  } finally {
    clearTimeout(budget);
    deadline.abort();
    owned.stop();
  }
}
