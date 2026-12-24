import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { suiteTimeout } from "./support/ownership.js";
import { assistantEnd, jsonl } from "./support/pi-events.js";
import { expectGone, isAlive, readPid } from "./support/processes.js";
import { cancelOnceReady, type StandIn } from "./support/run-agent.js";
import { standInPi, type Step } from "./support/stand-in-pi.js";
import { makeTempDir } from "./support/temp-dir.js";
import { stubTerminationTool } from "./support/windows-cleanup.js";

const partialWork: Step[] = [{ stdout: jsonl(assistantEnd("Half an answer")) }, { ready: true }, { hang: true }];
const exitsDuringCleanup: Step[] = [
  { stdout: jsonl(assistantEnd("Half an answer")) },
  { ready: true },
  { sleep: 300 },
  { exit: 0 },
];
const partialResult = { partialOutput: "Half an answer", usage: { input: 10, output: 5, turns: 1 } };

afterEach(() => vi.unstubAllEnvs());

async function isolateTempDir(): Promise<string> {
  const tmp = await makeTempDir();
  for (const variable of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(variable, tmp);
  return tmp;
}

describe("runAgent cancellation waits for cleanup", () => {
  it("returns cancelled only after the child and its descendant commands have exited", async () => {
    const standIn = await standInPi([{ descendant: true }, ...partialWork]);

    const result = await cancelOnceReady(standIn);

    expect(result).toMatchObject({ status: "cancelled", ...partialResult });
    expect(result.output).toBeUndefined();
    expect(isAlive((await standIn.readInvocation()).pid)).toBe(false);
    expect(isAlive(await readPid(standIn.leafPidFile))).toBe(false);
  });

  it(
    "returns cancelled after termination finishes successfully when the child exits before it does",
    suiteTimeout,
    async () => {
      const standIn = await standInPi(exitsDuringCleanup);
      const terminationFinished = join(standIn.dir, "termination-finished");
      await stubTerminationTool("succeeds", terminationFinished);

      const result = await cancelOnceReady(standIn);

      expect(existsSync(terminationFinished)).toBe(true);
      expect(result).toMatchObject({ status: "cancelled", ...partialResult });
      expect(result.error).toBeUndefined();
    },
  );
});

async function cancelAndExpectUnconfirmed(standIn: StandIn, tmp: string): Promise<void> {
  expect(await readdir(tmp)).toEqual([]);

  const result = await cancelOnceReady(standIn);

  expect(result).toMatchObject({ status: "failed", ...partialResult });
  expect(result.error).toMatch(/may still be running/i);
  expect(result.output).toBeUndefined();
  await expectGone((await standIn.readInvocation()).pid);
  expect(await readdir(tmp, { recursive: true, withFileTypes: true })).toEqual([]);
}

describe("runAgent cancellation that cannot confirm termination", () => {
  it("returns failed with a warning that commands may still be running when the termination tool is missing", async () => {
    const standIn = await standInPi(partialWork);
    const withoutTerminationTool = await makeTempDir();
    const tmp = await isolateTempDir();
    vi.stubEnv("PATH", withoutTerminationTool);

    await cancelAndExpectUnconfirmed(standIn, tmp);
  });

  it.each([
    ["while the child is still running", partialWork],
    ["after the child has already exited", exitsDuringCleanup],
  ])("returns failed with a warning when the termination tool fails %s", suiteTimeout, async (_when, steps) => {
    const standIn = await standInPi(steps);
    const terminationFinished = join(standIn.dir, "termination-finished");
    await stubTerminationTool("fails", terminationFinished);
    const tmp = await isolateTempDir();

    await cancelAndExpectUnconfirmed(standIn, tmp);

    expect(existsSync(terminationFinished)).toBe(true);
  });
});
