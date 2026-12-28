import { getEventListeners } from "node:events";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runAgent, type RunOptions } from "../src/runner.js";
import { backpressuredAgent } from "./support/instruction-pipes.js";
import {
  CANCEL_LIMIT_MS,
  expectUnconfirmedCleanup,
  partialResult,
  refuseTermination,
  suiteTimeout,
} from "./support/ownership.js";
import { assistantEnd, jsonl } from "./support/pi-events.js";
import { killRecordedProcessesOnFinish } from "./support/processes.js";
import { runOptions } from "./support/run-agent.js";
import { makeTempDir, writeFileIn } from "./support/temp-dir.js";
import { stubTerminationTool } from "./support/windows-cleanup.js";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** A child that breaks the instruction pipe, then runs `afterBreak`, and runs `onTerm` when cleanup sends SIGTERM. */
async function brokenPipeChild(onTerm: string, afterBreak = "") {
  const dir = await makeTempDir();
  killRecordedProcessesOnFinish(dir);
  const script = await writeFileIn(
    dir,
    "broken-pipe.mjs",
    `import { closeSync, writeFileSync, writeSync } from "node:fs";
writeFileSync("pi.pid", String(process.pid));
process.on("SIGTERM", () => { ${onTerm} });
writeSync(1, ${JSON.stringify(jsonl(assistantEnd(partialResult.partialOutput)))});
setInterval(() => {}, 1000);
closeSync(0);
${afterBreak}`,
  );
  return { dir, pi: { command: process.execPath, args: [script] }, pidFile: join(dir, "pi.pid") };
}

const run = (child: Awaited<ReturnType<typeof brokenPipeChild>>, overrides: Partial<RunOptions> = {}) =>
  runAgent(
    runOptions(child, { agent: backpressuredAgent, signal: AbortSignal.timeout(CANCEL_LIMIT_MS), ...overrides }),
  );

const pipeFailure = /^The instruction pipe failed: /;
const dialog = JSON.stringify(jsonl({ type: "extension_ui_request", id: "confirm-1", method: "confirm" }));

// Windows ends processes without a signal they could handle.
describe.skipIf(process.platform === "win32")("runAgent outcome after a broken instruction pipe", suiteTimeout, () => {
  it.each([
    ["the pipe failure when Pi turns SIGTERM into exit code 143", "process.exit(143);", pipeFailure],
    [
      "the pipe failure when Pi requests a dialog during cleanup",
      `writeSync(1, ${dialog}); process.exit(143);`,
      pipeFailure,
    ],
    ["the pipe failure when Pi ignores SIGTERM and cleanup kills it", "", pipeFailure],
    ["an independent exit code", "process.exit(3);", /^pi exited with code 3/],
    ["an independent signal", `process.kill(process.pid, "SIGABRT");`, /^pi was terminated by signal SIGABRT/],
    [
      "an independent SIGKILL before cleanup sends its own",
      `process.kill(process.pid, "SIGKILL");`,
      /^pi was terminated by signal SIGKILL/,
    ],
  ])("reports %s", async (_expected, onTerm, error) => {
    const result = await run(await brokenPipeChild(onTerm));

    expect(result).toMatchObject({ status: "failed", error: expect.stringMatching(error), ...partialResult });
    expect(result.error).not.toMatch(/may still be running/i);
  });

  it.each([
    ["exit code 143", "process.exit(143)", /^pi exited with code 143/],
    ["SIGKILL", `process.kill(process.pid, "SIGKILL")`, /^pi was terminated by signal SIGKILL/],
  ])("reports an independent %s that comes before cleanup signals the child", async (_status, end, error) => {
    const child = await brokenPipeChild("", `setTimeout(() => ${end}, 200);`);
    // Cleanup lists processes before it signals any, so a slow listing lets the child end first.
    await stubTerminationTool("succeeds", join(child.dir, "listed"));

    const result = await run(child);

    expect(result).toMatchObject({ status: "failed", error: expect.stringMatching(error), ...partialResult });
  });

  it("adds the cleanup warning to an independent exit code", async () => {
    const child = await brokenPipeChild("process.exit(3);");
    await refuseTermination({ ...child, readyFile: "", leafPidFile: child.pidFile }, ["SIGKILL"]);

    const result = await run(child);

    expectUnconfirmedCleanup(result);
    expect(result.error).toMatch(/^pi exited with code 3/);
  });

  it("releases the child and the abort signal when the child outlives cleanup", async () => {
    const child = await brokenPipeChild("");
    await refuseTermination({ ...child, readyFile: "", leafPidFile: child.pidFile });
    const { signal } = new AbortController();

    const result = await run(child, { signal });

    expectUnconfirmedCleanup(result);
    expect(getEventListeners(signal, "abort")).toEqual([]);
    // A listing that cleanup aborted may still be exiting.
    await vi.waitFor(() => expect(process.getActiveResourcesInfo()).not.toContain("ProcessWrap"));
  });

  it.each([
    ["has fallen out of the kept error output", 4500],
    ["is still in the kept error output", 0],
  ])("reports an extension load failure once with the pipe failure when it %s", async (_when, fillerLength) => {
    const loadFailure = 'Failed to load extension "broken-guard.mjs": factory failed';
    const errorOutput = JSON.stringify(`${loadFailure}\n${"z".repeat(fillerLength)}\n`);
    const child = await brokenPipeChild("process.exit(143);", `writeSync(2, ${errorOutput});`);
    const guard = await writeFileIn(child.dir, "broken-guard.mjs", "export default () => {};");

    const result = await run(child, { agent: { ...backpressuredAgent, extensions: [guard] }, agentDir: child.dir });

    expect(result).toMatchObject({ status: "failed", error: expect.stringMatching(pipeFailure), ...partialResult });
    expect(result.error?.split(loadFailure)).toHaveLength(2);
  });
});
