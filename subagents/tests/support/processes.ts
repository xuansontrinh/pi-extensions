import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, onTestFinished, vi } from "vitest";
import { trackOwnership, type Ownership } from "../../src/process-ownership.js";
import { observeRemovals } from "./temp-dir.js";

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  if (process.platform !== "linux") return true;
  try {
    // A zombie still answers signal 0 but has already exited.
    return !/^\d+ \(.*\) Z/.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return false;
  }
}

export async function readPid(file: string): Promise<number> {
  return vi.waitFor(
    () => {
      const pid = Number.parseInt(readFileSync(file, "utf8"), 10);
      if (Number.isNaN(pid)) throw new Error(`No pid in ${file}`);
      return pid;
    },
    { timeout: 10_000 },
  );
}

export const blockFor = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Reads a pid without yielding to the event loop, so the test process cannot observe an exit in the meantime. */
export function readPidSync(file: string, timeoutMs = 4000): number {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(file) || readFileSync(file, "utf8") === "") {
    if (Date.now() > deadline) throw new Error(`No pid in ${file}`);
    blockFor(5);
  }
  return Number(readFileSync(file, "utf8"));
}

export async function expectGone(pid: number): Promise<void> {
  await vi.waitFor(() => expect(isAlive(pid)).toBe(false), { timeout: 10_000 });
}

/** Kills the child and waits for its exit when the test finishes, unless it has exited by then. */
export function stopOnFinish(child: ChildProcess): ChildProcess {
  onTestFinished(async () => {
    if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, "exit");
    child.kill("SIGKILL");
    await exited;
  });
  return child;
}

export async function killAndWait(
  pids: number[],
  kill: typeof process.kill = (...args) => process.kill(...args),
): Promise<void> {
  for (const pid of pids) {
    try {
      kill(pid, "SIGKILL");
    } catch {
      // The process already exited.
    }
  }
  await Promise.all(pids.map(expectGone));
}

/** Starts processes of no fixture: one names `dir` on its command line, the other a path that only begins with it. */
export function startNaming(dir: string): number[] {
  return [dir, `${dir}-other`].map((path) => {
    const args = ["-e", "setInterval(() => {}, 1000)", path];
    return spawn(process.execPath, args, { detached: true, stdio: "ignore" }).pid!;
  });
}

/**
 * Expects the processes later passed to the returned function to have stopped by the time their fixture removes `dir`,
 * and the unrelated ones to outlive the fixture, then stops any still running. Call it before starting the fixture, so
 * that it runs after the fixture's finish hooks.
 */
export function expectStoppedAtRemoval(): (dir: string, pids: number[], unrelated?: number[]) => void {
  let fixture: { dir: string; pids: number[]; unrelated: number[] } = { dir: "", pids: [], unrelated: [] };
  let aliveAtRemoval: number[] | undefined;
  onTestFinished(async () => {
    const aliveAtEnd = fixture.pids.filter(isAlive);
    const unrelatedAtEnd = fixture.unrelated.filter(isAlive);
    await killAndWait([...aliveAtEnd, ...unrelatedAtEnd]);
    expect({ aliveAtRemoval, aliveAtEnd, unrelatedAtEnd, removed: !existsSync(fixture.dir) }).toEqual({
      aliveAtRemoval: [],
      aliveAtEnd: [],
      unrelatedAtEnd: fixture.unrelated,
      removed: true,
    });
  });
  observeRemovals((dir) => {
    if (dir === fixture.dir) aliveAtRemoval = fixture.pids.filter(isAlive);
  });
  return (dir, pids, unrelated = []) => {
    fixture = { dir, pids, unrelated };
  };
}

// Stops leftovers when an assertion fails before the code under test cleaned up. Waits for them to exit, since Windows
// cannot remove the working directory of a running process.
export function killRecordedProcessesOnFinish(
  dir: string,
  pidFiles = ["leaf.pid", "shell.pid", "pi.pid"],
  kill?: typeof process.kill,
): void {
  onTestFinished(async () => {
    const pids = pidFiles
      .map((name) => join(dir, name))
      .filter((file) => existsSync(file))
      .map((file) => Number.parseInt(readFileSync(file, "utf8"), 10));
    await killAndWait(pids, kill);
  });
}

/**
 * Stops the named processes when the test finishes. A process records its own pid as `<name>.pid`, and the one that
 * starts it records it as `<name>.spawned`, which reaches a process that never got to record itself. Name each process
 * before the one that starts it: finish hooks run last to first, so the starter has exited, and starts nothing more, by
 * the time the records of what it started are read.
 */
export function stopSpawnedOnFinish(dir: string, names: string[], kill?: typeof process.kill): void {
  for (const name of names) killRecordedProcessesOnFinish(dir, [`${name}.spawned`, `${name}.pid`], kill);
}

/** Records every signal sent through `process.kill`; the returned function lists the targets of one of them. */
export function recordSignals(): (name: NodeJS.Signals) => number[] {
  const kill = vi.spyOn(process, "kill");
  return (name) => kill.mock.calls.filter(([, signal]) => signal === name).map(([target]) => target);
}

/** Tracks the child's processes until the test finishes. */
export function track(child: ChildProcess): Ownership {
  const owned = trackOwnership(child);
  onTestFinished(() => owned.stop());
  return owned;
}
