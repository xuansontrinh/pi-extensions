import { spawn, type ChildProcess } from "node:child_process";
import { onTestFinished } from "vitest";
import { RUN_MARKER_VARIABLE, trackOwnership } from "../../src/process-ownership.js";
import { isAlive, killAndWait, killRecordedProcessesOnFinish, stopOnFinish } from "./processes.js";
import { makeTempDir } from "./temp-dir.js";

async function stopMarkedProcesses(child: ChildProcess, marker: string): Promise<void> {
  const owned = trackOwnership(child, marker);
  try {
    for (;;) {
      const running = (await owned.refresh()).filter(isAlive);
      if (owned.failure) throw owned.failure;
      if (running.length === 0) return;
      await killAndWait(running);
    }
  } finally {
    owned.stop();
  }
}

/**
 * Starts Node as a child carrying the run marker and stops it when the test finishes. On Unix that includes every
 * process that inherited the marker, whether or not it recorded its pid.
 */
export function spawnMarked(args: string[], marker: string, detached = true): ChildProcess {
  const child = spawn(process.execPath, args, {
    detached,
    env: { ...process.env, [RUN_MARKER_VARIABLE]: marker },
    stdio: "ignore",
  });
  // Finish hooks run last to first, so the child has exited and starts nothing more by the time this one lists.
  if (process.platform !== "win32") onTestFinished(() => stopMarkedProcesses(child, marker));
  return stopOnFinish(child);
}

/** Starts `node -e script` as a detached child carrying the run marker; `argsFor` receives its temp dir. */
export async function spawnMarkedChild(script: string, marker: string, argsFor: (dir: string) => string[]) {
  const dir = await makeTempDir();
  killRecordedProcessesOnFinish(dir);
  return { child: spawnMarked(["-e", script, ...argsFor(dir)], marker), dir };
}
