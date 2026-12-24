import { readdir } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  expectCancelled,
  expectUnconfirmedCleanup,
  hangingAfter,
  ownershipPi,
  partialResult,
  refuseTermination,
  startRun,
  suiteTimeout,
  type Holder,
} from "./support/ownership.js";
import { makeTempDir } from "./support/temp-dir.js";

const holdingOutput = (holder: Holder) => hangingAfter({ holder: { hold: true, ...holder } });

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function isolateTempDir(): Promise<string> {
  const tmp = await makeTempDir();
  for (const variable of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(variable, tmp);
  return tmp;
}

describe("runAgent cancellation while a command holds the output channel", suiteTimeout, () => {
  it("returns cancelled with partial output and usage once cleanup stops the command", async () => {
    const run = await startRun(await ownershipPi(holdingOutput({})));

    expectCancelled(await run.cancel());
  });

  it("returns failed with the cleanup warning, partial output and usage when a command that cannot be stopped keeps the channel open", async () => {
    const standIn = await ownershipPi(holdingOutput({ ignoreTerm: true }));
    await refuseTermination(standIn);
    const tmp = await isolateTempDir();
    const run = await startRun(standIn);

    expectUnconfirmedCleanup(await run.cancel());
    expect(await readdir(tmp, { recursive: true, withFileTypes: true })).toEqual([]);
  });

  it("returns without success, with partial output and usage, when a command it cannot find keeps the channel open", async () => {
    const standIn = await ownershipPi(holdingOutput({ scrubEnv: true }));
    const tmp = await isolateTempDir();
    const run = await startRun(standIn);

    const result = await run.cancel();

    expect(result.status).not.toBe("completed");
    expect(result).toMatchObject(partialResult);
    expect(result.output).toBeUndefined();
    expect(await readdir(tmp, { recursive: true, withFileTypes: true })).toEqual([]);
  });
});
