import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { expectUnconfirmedCleanup, hangingAfter, ownershipPi, startRun, suiteTimeout } from "./support/ownership.js";
import { isAlive, readPid } from "./support/processes.js";

// A /proc directory that never lists, as on a host whose filesystem calls hang.
vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...original,
    readdir: ((path: string, ...rest: unknown[]) =>
      path === "/proc"
        ? new Promise(() => {})
        : (original.readdir as (...args: unknown[]) => unknown)(path, ...rest)) as typeof original.readdir,
  };
});

describe.skipIf(process.platform !== "linux")("cancellation while the marker scan never answers", suiteTimeout, () => {
  it("still stops pi, and returns failed with the cleanup warning, partial output and usage", async () => {
    const standIn = await ownershipPi(hangingAfter());
    const run = await startRun(standIn);
    const piPid = await readPid(join(standIn.dir, "pi.pid"));

    const result = await run.cancel();

    expect(isAlive(piPid)).toBe(false);
    expectUnconfirmedCleanup(result);
  });
});
