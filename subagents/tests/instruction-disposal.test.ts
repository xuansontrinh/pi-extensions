import { basename } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agentEnd, assistantEnd, jsonl, sessionHeader, settled } from "./support/pi-events.js";
import {
  CANCEL_LIMIT_MS,
  hangingAfter,
  ownershipPi,
  partialResult,
  refuseTermination,
  startRun,
  suiteTimeout,
  type OwnershipPi,
} from "./support/ownership.js";
import { runToEnd } from "./support/run-agent.js";
import { makeTempDir } from "./support/temp-dir.js";

const removal = vi.hoisted(() => ({
  mode: "passes" as "passes" | "fails" | "stalls",
  attempts: [] as string[],
  stalled: [] as { finish: (error?: Error) => void }[],
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    rm: async (path: Parameters<typeof actual.rm>[0], options?: Parameters<typeof actual.rm>[1]) => {
      if (removal.mode === "passes" || !basename(String(path)).startsWith("pi-subagent-"))
        return actual.rm(path, options);
      removal.attempts.push(String(path));
      if (removal.mode === "fails") throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
      return new Promise<void>((resolve, reject) =>
        removal.stalled.push({
          finish: (error) => (error ? reject(error) : actual.rm(path, options).then(resolve, reject)),
        }),
      );
    },
  };
});

// Instruction directories that a mocked removal leaves behind must land in a directory the test removes itself.
beforeEach(async () => {
  const dir = await makeTempDir();
  for (const variable of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(variable, dir);
});

afterEach(() => {
  removal.stalled.splice(0).forEach(({ finish }) => finish());
  removal.mode = "passes";
  removal.attempts = [];
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const completed = (text: string) => [{ stdout: jsonl(sessionHeader, assistantEnd(text), agentEnd(), settled()) }];
const instructionsWarning = /temporary instructions may remain on disk/i;
const commandsWarning = /may still be running/i;

async function cancelWhileRemovalIs(mode: typeof removal.mode, standIn?: OwnershipPi) {
  const run = await startRun(standIn ?? (await ownershipPi(hangingAfter())));
  removal.mode = mode;
  const cancelledAt = Date.now();
  const result = await run.cancel();
  return { result, elapsedMs: Date.now() - cancelledAt };
}

describe("instruction removal that fails", () => {
  it("returns failed with the answer as partialOutput, usage and the instructions warning for a completed run", async () => {
    removal.mode = "fails";

    const result = await runToEnd(completed("The answer"));

    expect(result).toMatchObject({
      status: "failed",
      partialOutput: "The answer",
      usage: { input: 10, output: 5, turns: 1 },
    });
    expect(result.output).toBeUndefined();
    expect(result.error).toMatch(instructionsWarning);
    expect(result.error).not.toMatch(commandsWarning);
    expect(removal.attempts).toHaveLength(1);
  });

  it("keeps the exit code and stderr of a failed run next to the instructions warning", async () => {
    removal.mode = "fails";

    const result = await runToEnd([
      { stdout: jsonl(assistantEnd("Some findings")) },
      { stderr: "kaboom\n" },
      { exit: 3 },
    ]);

    expect(result).toMatchObject({
      status: "failed",
      partialOutput: "Some findings",
      usage: { input: 10, output: 5, turns: 1 },
    });
    expect(result.error).toMatch(/exit.*3|3.*exit/i);
    expect(result.error).toContain("kaboom");
    expect(result.error).toMatch(instructionsWarning);
    expect(result.error).not.toMatch(commandsWarning);
  });

  it(
    "returns failed with partial output, usage and only the instructions warning for a cancelled run",
    suiteTimeout,
    async () => {
      const { result } = await cancelWhileRemovalIs("fails");

      expect(result).toMatchObject({ status: "failed", ...partialResult });
      expect(result.output).toBeUndefined();
      expect(result.error).toMatch(instructionsWarning);
      expect(result.error).not.toMatch(commandsWarning);
      expect(removal.attempts).toHaveLength(1);
    },
  );

  it("warns about both the commands and the instructions when cleanup was unconfirmed too", suiteTimeout, async () => {
    const standIn = await ownershipPi(hangingAfter({ holder: { lingerMs: 1500, ignoreTerm: true } }));
    await refuseTermination(standIn);

    const { result } = await cancelWhileRemovalIs("fails", standIn);

    expect(result).toMatchObject({ status: "failed", ...partialResult });
    expect(result.error).toMatch(commandsWarning);
    expect(result.error).toMatch(instructionsWarning);
  });
});

describe("instruction removal that stalls during cancellation", () => {
  it(
    "returns failed with partial output, usage and the instructions warning within 10 seconds of cancelling",
    suiteTimeout,
    async () => {
      const { result, elapsedMs } = await cancelWhileRemovalIs("stalls");

      expect(elapsedMs).toBeLessThan(CANCEL_LIMIT_MS);
      expect(removal.stalled).toHaveLength(1);
      expect(result).toMatchObject({ status: "failed", ...partialResult });
      expect(result.output).toBeUndefined();
      expect(result.error).toMatch(instructionsWarning);
      expect(result.error).not.toMatch(commandsWarning);
    },
  );

  it.each([
    ["finishes", undefined],
    ["fails", new Error("EBUSY: resource busy or locked")],
  ])(
    "starts no further removal when the submitted one %s after the result has returned",
    suiteTimeout,
    async (_outcome, error) => {
      await cancelWhileRemovalIs("stalls");
      const submitted = [...removal.attempts];

      removal.stalled.forEach(({ finish }) => finish(error));
      await sleep(500);

      expect(removal.attempts).toEqual(submitted);
    },
  );
});
