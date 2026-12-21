import { spawn } from "node:child_process";
import { RUN_MARKER_VARIABLE } from "../../src/process-ownership.js";
import { killRecordedProcessesOnFinish } from "./processes.js";
import { makeTempDir } from "./temp-dir.js";

/** Starts `node -e script` as a detached child carrying the run marker; `argsFor` receives its temp dir. */
export async function spawnMarkedChild(script: string, marker: string, argsFor: (dir: string) => string[]) {
  const dir = await makeTempDir();
  killRecordedProcessesOnFinish(dir);
  const child = spawn(process.execPath, ["-e", script, ...argsFor(dir)], {
    detached: true,
    env: { ...process.env, [RUN_MARKER_VARIABLE]: marker },
    stdio: "ignore",
  });
  return { child, dir };
}
