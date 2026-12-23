import { readFileSync } from "node:fs";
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

// Stops leftovers when an assertion fails before the code under test cleaned up.
export function killRecordedProcessesOnFinish(
  dir: string,
  pidFiles = ["leaf.pid", "shell.pid", "pi.pid"],
  kill: typeof process.kill = (...args) => process.kill(...args),
): void {
  onTestFinished(() => {
    for (const name of pidFiles) {
      try {
        kill(Number.parseInt(readFileSync(join(dir, name), "utf8"), 10), "SIGKILL");
      } catch {
        // The pid file was never written or the process already exited.
      }
    }
  });
}
