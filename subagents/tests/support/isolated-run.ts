import { vi } from "vitest";
import { runAgent } from "../../src/runner.js";
import { runOptions, type StandIn } from "./run-agent.js";
import { makeTempDir } from "./temp-dir.js";

/** Points the temporary directory at a fresh one, so what a run leaves behind can be listed. */
export async function isolateTempDir() {
  const dir = await makeTempDir();
  for (const variable of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(variable, dir);
  return dir;
}

export const runWithSignal = (standIn: StandIn, signal: AbortSignal) => runAgent(runOptions(standIn, { signal }));
