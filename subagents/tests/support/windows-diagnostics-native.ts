import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync, readdirSync, watch } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { vi } from "vitest";
import { errorCode, powershellPath, TOOL_TIMEOUT, until, WINDOWS_LISTING_ARGS } from "../../src/process-ownership.js";
import type { RunResult } from "../../src/runner.js";
import { isolateTempDir } from "./isolated-run.js";
import { CANCEL_LIMIT_MS } from "./ownership.js";
import { expectGone } from "./processes.js";
import { startUntilReady } from "./run-agent.js";
import { standInPi } from "./stand-in-pi.js";
import { makeTempDir } from "./temp-dir.js";
import { exitsDuringCleanup, stubTerminationTool } from "./windows-cleanup.js";
import { IncompleteNativeObservation, type DiagnosticKind, type Observation } from "./windows-diagnostics.js";

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});

type AtReturn = Pick<Observation, "filesDuring" | "filesAtReturn" | "returnMs">;

async function observeTempDir(
  dir: string,
  run: (snapshot: () => AtReturn) => Promise<Omit<Observation, "filesAfter">>,
) {
  const entries = () => readdirSync(dir, { encoding: "utf8", recursive: true });
  if (entries().length !== 0) throw new IncompleteNativeObservation("Temporary directory was not empty at start.");
  const seen = new Set<string>();
  let watcherFailed = false;
  const watcher = watch(dir, { recursive: true }, (_event, fileName) => {
    if (fileName === null) watcherFailed = true;
    else seen.add(fileName);
  });
  watcher.on("error", () => (watcherFailed = true));
  try {
    const observation = await run(() => {
      const returnMs = performance.now();
      const filesAtReturn = entries();
      return { returnMs, filesDuring: [...new Set([...seen, ...filesAtReturn])], filesAtReturn };
    });
    await delay(500);
    if (watcherFailed) throw new IncompleteNativeObservation("Temporary directory watcher was incomplete.");
    return { ...observation, filesAfter: entries() };
  } finally {
    watcher.close();
  }
}

function observeLifecycle(child: ChildProcess) {
  const times: Partial<Pick<Observation, "startMs" | "exitMs" | "closeMs">> = {};
  child.once("spawn", () => (times.startMs = performance.now()));
  child.once("exit", () => (times.exitMs = performance.now()));
  const closed = new Promise<void>((resolve) =>
    child.once("close", () => {
      times.closeMs = performance.now();
      resolve();
    }),
  );
  return { times, closed };
}

async function observeListing(kind: "normal" | "interrupted", attempt: number): Promise<Observation> {
  const dir = await makeTempDir();
  return observeTempDir(dir, async (snapshot) => {
    const controller = new AbortController();
    const deadline = AbortSignal.timeout(TOOL_TIMEOUT.timeout + 1_000);
    let interruptMs: number | undefined;
    let interrupt: NodeJS.Timeout | undefined;
    const listing = promisify(execFile)(powershellPath(), WINDOWS_LISTING_ARGS, {
      ...TOOL_TIMEOUT,
      maxBuffer: 64 * 1024 * 1024,
      windowsHide: true,
      env: { ...process.env, LC_ALL: "C", TMPDIR: dir, TEMP: dir, TMP: dir },
      signal: controller.signal,
    });
    const { child } = listing;
    const { times, closed } = observeLifecycle(child);
    if (kind === "interrupted") {
      // Cover different points in startup without waiting for the very files the control is measuring.
      child.once("spawn", () => {
        interrupt = setTimeout(
          () => {
            interruptMs = performance.now();
            controller.abort();
          },
          25 * (1 + ((attempt - 1) % 4)),
        );
      });
    }
    try {
      const outcome = await until(listing, deadline).then(
        ({ stdout }) => (/^\d+ \d+ \d+\r?$/m.test(stdout) ? "listed" : "empty"),
        (error) => errorCode(error),
      );
      const atReturn = snapshot();
      await until(closed, deadline);
      const { startMs, exitMs, closeMs } = times;
      if (
        startMs === undefined ||
        exitMs === undefined ||
        closeMs === undefined ||
        (kind === "normal" ? outcome !== "listed" : outcome !== "ABORT_ERR" || interruptMs === undefined)
      ) {
        throw new IncompleteNativeObservation("PowerShell listing did not reach the expected outcome.");
      }
      return { startMs, exitMs, closeMs, ...(interruptMs === undefined ? {} : { interruptMs }), ...atReturn };
    } finally {
      clearTimeout(interrupt);
      if (times.exitMs === undefined) child.kill(TOOL_TIMEOUT.killSignal);
    }
  });
}

export function checkCancellationResult({ status, error }: Pick<RunResult, "status" | "error">): void {
  if (status !== "failed" || !error?.includes("taskkill exited with code 1")) {
    throw new IncompleteNativeObservation("The cancellation did not report the expected termination failure.");
  }
  if (/clean up after the Windows launcher/i.test(error)) {
    throw new IncompleteNativeObservation("Windows scratch cleanup failed.");
  }
}

async function observeCancellation(): Promise<Observation> {
  const standIn = await standInPi(exitsDuringCleanup);
  const finishedFile = join(standIn.dir, "termination-finished");
  const { spawn: realSpawn } = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  try {
    await stubTerminationTool("fails", finishedFile);
    const dir = await isolateTempDir();
    return await observeTempDir(dir, async (snapshot) => {
      let launcher: ReturnType<typeof observeLifecycle> | undefined;
      let toolFailedMs: number | undefined;
      vi.mocked(spawn).mockImplementation((command, args, options) => {
        const child = realSpawn(command, args, options);
        if (options?.cwd === standIn.dir) launcher = observeLifecycle(child);
        if (command === "taskkill")
          child.once("exit", (code) => {
            if (code === 1) toolFailedMs = performance.now();
          });
        return child;
      });
      const { running, abort } = await startUntilReady(standIn);
      const interruptMs = performance.now();
      const deadline = AbortSignal.timeout(CANCEL_LIMIT_MS);
      abort();
      const result = await until(running, deadline);
      const atReturn = snapshot();
      if (launcher) await until(launcher.closed, deadline);
      const { startMs, exitMs, closeMs } = launcher?.times ?? {};
      if (
        startMs === undefined ||
        exitMs === undefined ||
        closeMs === undefined ||
        toolFailedMs === undefined ||
        exitMs >= toolFailedMs ||
        !existsSync(finishedFile)
      ) {
        throw new IncompleteNativeObservation("The termination tool was not observed failing after launcher exit.");
      }
      checkCancellationResult(result);
      await expectGone((await standIn.readInvocation()).pid);
      // Do not let test teardown signal a PID that could be reused in a later repetition.
      await rm(join(standIn.dir, "pi.pid"));
      return { startMs, interruptMs, exitMs, closeMs, ...atReturn };
    });
  } finally {
    vi.mocked(spawn).mockRestore();
    vi.unstubAllEnvs();
  }
}

export function observeWindows(kind: DiagnosticKind, attempt: number): Promise<Observation> {
  return kind === "cancellation" ? observeCancellation() : observeListing(kind, attempt);
}
