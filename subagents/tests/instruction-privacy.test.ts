import { execFile, execFileSync, spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, expect, it, vi } from "vitest";
import { runAgent, type RunResult } from "../src/runner.js";
import { decodedScript } from "./support/cleanup-harness.js";
import { isolateTempDir } from "./support/isolated-run.js";
import { suiteTimeout } from "./support/ownership.js";
import { localPi, localReply, messageText } from "./support/local-pi.js";
import { agent, runOptions } from "./support/run-agent.js";
import { standInPi } from "./support/stand-in-pi.js";
import { writeFileIn } from "./support/temp-dir.js";

vi.mock("node:child_process", { spy: true });

const markers = ["dummy-private-instruction-81f4", "dummy-private-instruction-42ba"];
const instructions = `First line: ${markers[0]}\nSecond line: ${markers[1]}`;
const privateAgent = { ...agent, instructions };
const contention = fileURLToPath(new URL("./fixtures/instruction-contention.mjs", import.meta.url));

interface ContentionObservation {
  result: RunResult;
  elapsedMs: number;
  handoffFiles: string[] | null;
  beforeRelease: string[];
  lateFiles: string[];
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

it.skipIf(process.platform !== "linux")(
  "returns within the cancellation deadline without writing private instructions after return",
  suiteTimeout,
  async () => {
    const standIn = await standInPi([{ ready: true }, { hang: true }]);
    const scratch = await isolateTempDir();
    const fifo = join(standIn.dir, "worker-gate");
    execFileSync("mkfifo", [fifo]);

    const { stdout } = await promisify(execFile)(
      process.execPath,
      [contention, fifo, scratch, standIn.readyFile, JSON.stringify(runOptions(standIn, { agent: privateAgent }))],
      { env: { ...process.env, UV_THREADPOOL_SIZE: "1" }, timeout: 15_000, killSignal: "SIGKILL" },
    );
    const { result, elapsedMs, handoffFiles, beforeRelease, lateFiles } = JSON.parse(stdout) as ContentionObservation;

    // Real timers can dispatch slightly late on a busy CI runner.
    expect(elapsedMs).toBeLessThanOrEqual(8_000 + 250);
    expect(["cancelled", "failed"]).toContain(result.status);
    if (result.status === "failed") {
      expect(result.error).toMatch(
        /temporary instructions may remain on disk|may still be running|clean\s*up|instruction (?:pipe|handoff|delivery)/i,
      );
    }
    expect(lateFiles, "files containing private instructions only after the filesystem worker was released").toEqual(
      [],
    );
    expect(handoffFiles ?? [], "private files at child readiness").toEqual([]);
    expect(beforeRelease, "private files at return").toEqual([]);
  },
);

it(
  "appends the agent body without exposing it in child or launcher arguments or environment",
  suiteTimeout,
  async () => {
    const { dir, options, requests } = await localPi();
    const exposureFile = join(dir, "instruction-exposure.json");
    const probe = await writeFileIn(
      dir,
      "check-exposure.mjs",
      `import { writeFileSync } from "node:fs";
const containsMarker = (values) => values.some((value) => ${JSON.stringify(markers)}.some((marker) => value.includes(marker)));
writeFileSync(${JSON.stringify(exposureFile)}, JSON.stringify({
  args: containsMarker([...process.execArgv, ...process.argv]),
  env: containsMarker(Object.entries(process.env).flat()),
}));`,
    );

    const pi = { command: process.execPath, args: ["--import", pathToFileURL(probe).href, ...options.pi!.args] };
    const result = await runAgent({ ...options, agent: privateAgent, pi });

    expect(result).toMatchObject({ status: "completed", output: localReply });
    expect(requests).toHaveLength(1);
    expect(messageText(requests[0]!, "system").join("\n")).toContain(instructions);
    expect(JSON.parse(await readFile(exposureFile, "utf8"))).toEqual({ args: false, env: false });
    expect(spawn).toHaveBeenCalled();
    for (const [command, args, options] of vi.mocked(spawn).mock.calls) {
      const launchArgs = Array.isArray(args) ? args : [];
      const launchOptions = options ?? args;
      const launchEnv = (launchOptions && "env" in launchOptions ? launchOptions.env : undefined) ?? process.env;
      const encodedAt = launchArgs.findIndex((arg) => arg.toLowerCase() === "-encodedcommand");
      const script = encodedAt < 0 ? "" : decodedScript(launchArgs.slice(encodedAt + 1, encodedAt + 2));
      for (const marker of markers) {
        expect(
          [command, ...launchArgs, script].some((value) => value.includes(marker)),
          "spawn arguments",
        ).toBe(false);
        expect(
          Object.entries(launchEnv)
            .flat()
            .some((value) => value?.includes(marker)),
          "spawn environment",
        ).toBe(false);
      }
    }
  },
);
