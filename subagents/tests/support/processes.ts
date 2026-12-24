import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, onTestFinished, vi } from "vitest";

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

export async function expectGone(pid: number): Promise<void> {
  await vi.waitFor(() => expect(isAlive(pid)).toBe(false), { timeout: 10_000 });
}

// Stops leftovers when an assertion fails before the code under test cleaned up. Waits for them to exit, since Windows
// cannot remove the working directory of a running process.
export function killRecordedProcessesOnFinish(
  dir: string,
  pidFiles = ["leaf.pid", "shell.pid", "pi.pid"],
  kill: typeof process.kill = (...args) => process.kill(...args),
): void {
  onTestFinished(async () => {
    const pids = pidFiles
      .map((name) => join(dir, name))
      .filter((file) => existsSync(file))
      .map((file) => Number.parseInt(readFileSync(file, "utf8"), 10));
    for (const pid of pids) {
      try {
        kill(pid, "SIGKILL");
      } catch {
        // The process already exited.
      }
    }
    await Promise.all(pids.map(expectGone));
  });
}
