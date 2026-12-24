import { afterEach, describe, expect, it, vi } from "vitest";
import { expectGone, isAlive, readPid } from "./support/processes.js";
import {
  expectCancelled,
  expectUnconfirmedCleanup,
  hangingAfter,
  ownershipPi,
  refuseTermination,
  startRun,
  startUnrelatedProcess,
  suiteTimeout,
  type Holder,
} from "./support/ownership.js";

const windows = process.platform === "win32";

const withHolder = (holder: Holder) => hangingAfter({ holder: { lingerMs: 1500, ...holder } });

const refusals: [string, NodeJS.Signals[]][] = windows
  ? [["the termination tool fails", []]]
  : [
      ["the system refuses every signal", ["SIGTERM", "SIGKILL"]],
      ["the system refuses only the forced kill", ["SIGKILL"]],
    ];

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("runAgent ownership of descendant commands", suiteTimeout, () => {
  it.each([
    ["with the run's environment", {}],
    ["with a cleaned environment", { scrubEnv: true }],
  ])("stops a command in its own process group that outlived its parent, %s", async (_name, holder) => {
    const standIn = await ownershipPi(withHolder(holder));
    const run = await startRun(standIn);
    const leaf = await readPid(standIn.leafPidFile);
    expect(isAlive(leaf)).toBe(true);

    const result = await run.cancel();

    expectCancelled(result);
    expect(isAlive(leaf)).toBe(false);
  });

  // Windows stops processes without running shutdown handlers, so the child cannot start anything while being stopped.
  it.skipIf(windows)("stops a command that the child starts while it is being stopped", async () => {
    const standIn = await ownershipPi(hangingAfter({ spawnOnTerm: true }));
    const run = await startRun(standIn);

    expectCancelled(await run.cancel());
    expect(isAlive(await readPid(standIn.leafPidFile))).toBe(false);
  });

  it("leaves a process that belongs to no run running", async () => {
    const unrelated = await readPid(await startUnrelatedProcess());
    const standIn = await ownershipPi(withHolder({ lingerMs: 0 }));
    const run = await startRun(standIn);
    const leaf = await readPid(standIn.leafPidFile);

    await run.cancel();

    await expectGone(leaf);
    expect(isAlive(unrelated)).toBe(true);
  });

  it("stops only the commands of the run that is cancelled", async () => {
    const cancelled = await ownershipPi(withHolder({}));
    const other = await ownershipPi(withHolder({}));
    const cancelledRun = await startRun(cancelled);
    const otherRun = await startRun(other);
    const [cancelledLeaf, otherLeaf] = [await readPid(cancelled.leafPidFile), await readPid(other.leafPidFile)];

    await cancelledRun.cancel();

    await expectGone(cancelledLeaf);
    expect(isAlive(otherLeaf)).toBe(true);
    expect(await otherRun.cancel()).toMatchObject({ status: "cancelled" });
    await expectGone(otherLeaf);
  });

  it.each(refusals)(
    "returns failed with a warning that commands may still be running when %s",
    async (_name, refused) => {
      const standIn = await ownershipPi(withHolder({ ignoreTerm: true }));
      await refuseTermination(standIn, refused);
      const run = await startRun(standIn);

      expectUnconfirmedCleanup(await run.cancel());
    },
  );
});
