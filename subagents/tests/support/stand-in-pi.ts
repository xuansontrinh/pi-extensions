import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { killRecordedProcessesOnFinish } from "./processes.js";
import { makeTempDir } from "./temp-dir.js";

export type Step =
  | { stdout: string }
  | { stderr: string }
  | { sleep: number }
  | { descendant: true }
  | { ready: true }
  | { acknowledge: true }
  | { closeInputAfter: string }
  | { hang: true }
  | { exit: number };

export interface Invocation {
  pid: number;
  cwd: string;
  args: string[];
  appendSystemPrompt: string[];
  task?: string;
}

const fixture = fileURLToPath(new URL("../fixtures/stand-in-pi.mjs", import.meta.url));

/** A stand-in for the pi executable that records how it was launched, then plays back `steps`. */
export async function standInPi(steps: Step[]) {
  const dir = await makeTempDir();
  killRecordedProcessesOnFinish(dir);
  const scenario = join(dir, "scenario.json");
  await writeFile(scenario, JSON.stringify({ steps }));
  return {
    dir,
    pi: { command: process.execPath, args: [fixture, scenario] },
    readyFile: join(dir, "ready"),
    leafPidFile: join(dir, "leaf.pid"),
    invocationFile: join(dir, "invocation.json"),
    readInvocation: async () => JSON.parse(await readFile(join(dir, "invocation.json"), "utf8")) as Invocation,
  };
}
