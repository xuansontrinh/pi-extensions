import { readdir, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { backpressuredAgent, expectInputPipesReleased, observeInstructionPipes } from "./support/instruction-pipes.js";
import { isolateTempDir } from "./support/isolated-run.js";
import { partialResult, suiteTimeout } from "./support/ownership.js";
import { assistantEnd, jsonl } from "./support/pi-events.js";
import { expectGone } from "./support/processes.js";
import { agent, startUntilReady } from "./support/run-agent.js";
import { standInPi } from "./support/stand-in-pi.js";
import { writeFileIn } from "./support/temp-dir.js";

vi.mock("node:child_process", { spy: true });

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

it.each([
  ["before reading the instructions", agent],
  ["with more instructions queued than the unread pipe can accept", backpressuredAgent],
] as const)(
  "releases input and reports partial output, usage, exit code and stderr when Pi exits %s",
  suiteTimeout,
  async (_when, childAgent) => {
    const standIn = await standInPi([
      { stdout: jsonl(assistantEnd(partialResult.partialOutput)) },
      { stderr: "Pi exited before reading its input.\n" },
      { exit: 3 },
    ]);
    const release = join(standIn.dir, "release");
    const gate = await writeFileIn(
      standIn.dir,
      "hold-pi-before-exit.mjs",
      `import { existsSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
writeFileSync(${JSON.stringify(standIn.readyFile)}, "");
while (!existsSync(${JSON.stringify(release)})) await sleep(10);`,
    );
    const pi = { ...standIn.pi, args: ["--import", pathToFileURL(gate).href, ...standIn.pi.args] };
    const scratch = await isolateTempDir();
    const { running } = await startUntilReady({ ...standIn, pi }, { agent: childAgent });
    const delivery = await observeInstructionPipes(
      basename(standIn.pi.args[0]!),
      scratch,
      childAgent.instructions,
      childAgent === backpressuredAgent,
    ).finally(() => writeFile(release, ""));
    const result = await running;

    expect(result).toMatchObject({ status: "failed", ...partialResult });
    expect(result.output).toBeUndefined();
    expect(result.error).toMatch(/exit.*3|3.*exit/i);
    expect(result.error).toContain("Pi exited before reading its input.");
    expect(result.error).not.toMatch(/may still be running/i);
    expectInputPipesReleased(delivery);
    await expectGone((await standIn.readInvocation()).pid);
    expect(await readdir(scratch)).toEqual([]);
  },
);
