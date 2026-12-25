import { existsSync, writeFileSync } from "node:fs";
import { chmod, readdir } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isolateTempDir } from "./support/isolated-run.js";
import { suiteTimeout } from "./support/ownership.js";
import { assistantEnd, jsonl } from "./support/pi-events.js";
import { expectGone, isAlive, killRecordedProcessesOnFinish, readPid } from "./support/processes.js";
import { agent, cancelOnceReady, startUntilReady, type StandIn } from "./support/run-agent.js";
import { standInPi, type Step } from "./support/stand-in-pi.js";
import { makeTempDir, writeFileIn } from "./support/temp-dir.js";
import { exitsDuringCleanup, stubTerminationTool } from "./support/windows-cleanup.js";

const partialWork: Step[] = [{ stdout: jsonl(assistantEnd("Half an answer")) }, { ready: true }, { hang: true }];
const partialResult = { partialOutput: "Half an answer", usage: { input: 10, output: 5, turns: 1 } };

afterEach(() => vi.unstubAllEnvs());

describe("runAgent cancellation waits for cleanup", () => {
  it("returns cancelled only after the child and its descendant commands have exited", async () => {
    const standIn = await standInPi([{ descendant: true }, ...partialWork]);

    const result = await cancelOnceReady(standIn);

    expect(result).toMatchObject({ status: "cancelled", ...partialResult });
    expect(result.output).toBeUndefined();
    expect(isAlive((await standIn.readInvocation()).pid)).toBe(false);
    expect(isAlive(await readPid(standIn.leafPidFile))).toBe(false);
  });

  it.skipIf(process.platform !== "linux")(
    "stops an unmarked detached descendant of an acknowledged RPC child that exits on EOF",
    suiteTimeout,
    async () => {
      const dir = await makeTempDir();
      killRecordedProcessesOnFinish(dir);
      const leaf = fileURLToPath(new URL("./fixtures/leaf.mjs", import.meta.url));
      const fixture = new URL("./fixtures/instruction-prompt.mjs", import.meta.url).href;
      const script = await writeFileIn(
        dir,
        "exit-on-eof.mjs",
        `import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { receiveInstructionPrompt } from ${JSON.stringify(fixture)};
writeFileSync("pi.pid", String(process.pid));
await receiveInstructionPrompt({ keepInputOpen: true });
spawn(process.execPath, [${JSON.stringify(leaf)}, "leaf.pid"], { detached: true, env: {}, stdio: "ignore" }).unref();
process.stdin.resume();`,
      );
      // Hide the leaf from periodic polls and give EOF time to cause exit before the cancellation snapshot.
      const ps = await writeFileIn(
        dir,
        "ps",
        `#!/bin/sh
[ -f "$(dirname "$0")/inspect" ] || exit 0
sleep 0.3
PATH="$TEST_ORIGINAL_PATH" exec ps "$@"
`,
      );
      await chmod(ps, 0o755);
      vi.stubEnv("TEST_ORIGINAL_PATH", process.env.PATH);
      vi.stubEnv("PATH", `${dir}${delimiter}${process.env.PATH}`);
      const pi = { command: process.execPath, args: [script] };
      const leafPidFile = join(dir, "leaf.pid");
      const { running, abort } = await startUntilReady({ dir, pi, readyFile: leafPidFile });
      const leafPid = await readPid(leafPidFile);
      expect(isAlive(leafPid)).toBe(true);

      writeFileSync(join(dir, "inspect"), "");
      abort();

      expect(await running).toMatchObject({ status: "cancelled" });
      expect(isAlive(await readPid(join(dir, "pi.pid")))).toBe(false);
      expect(isAlive(leafPid)).toBe(false);
    },
  );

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
  expect(/clean up after the Windows launcher/i.test(result.error ?? ""), "Windows scratch cleanup failed").toBe(false);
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

  it.each([
    ["an unrelated temporary file", "unexpected.txt", "unrelated contents"],
    ["private instructions in a policy-named script", "__PSScriptPolicyTest_examplea.abc.ps1", agent.instructions],
    ["private instructions in a policy-named module", "__PSScriptPolicyTest_exampleb.abc.psm1", agent.instructions],
  ])("fails the cancellation cleanup check for %s", suiteTimeout, async (_description, name, contents) => {
    const standIn = await standInPi(exitsDuringCleanup);
    await stubTerminationTool("fails", join(standIn.dir, "termination-finished"));
    const tmp = await isolateTempDir();
    const preload = await writeFileIn(
      standIn.dir,
      "leave-temporary-file.mjs",
      `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(join(tmp, name))}, ${JSON.stringify(contents)});`,
    );
    const pi = { ...standIn.pi, args: ["--import", pathToFileURL(preload).href, ...standIn.pi.args] };

    await expect(cancelAndExpectUnconfirmed({ ...standIn, pi }, tmp)).rejects.toMatchObject({
      actual: expect.arrayContaining([expect.objectContaining({ name })]),
      expected: [],
    });
  });
});
