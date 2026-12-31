import { spawn, type ChildProcessByStdio } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { Readable, Writable } from "node:stream";
import {
  BUDGET_MS,
  isRunning,
  ownedLaunch,
  releaseLaunch,
  trackOwnership,
  verifyUnixOwnership,
  type Launch,
  type Ownership,
} from "./process-ownership.js";
import { terminateProcessTree, type CausedStatuses } from "./process-tree.js";
import type { RunResult } from "./runner.js";

const CHANNEL_GRACE_MS = 500;
const RELEASE_MS = 3000;

export interface ProcessResources {
  cancelledAt?: number;
  launch?: Launch;
  owned?: Ownership;
}

export const remainingMs = ({ cancelledAt = Date.now() }: ProcessResources) =>
  Math.max(0, cancelledAt + BUDGET_MS - Date.now());

export function withCleanupFailure({ output, ...result }: RunResult, warning: string): RunResult {
  return {
    ...result,
    status: "failed",
    ...(output !== undefined && { partialOutput: output }),
    error: result.error ? `${result.error}\n${warning}` : warning,
  };
}

export async function withProcessCleanup(
  signal: AbortSignal | undefined,
  resources: ProcessResources,
  execute: () => Promise<RunResult>,
): Promise<RunResult> {
  const markCancelled = () => (resources.cancelledAt ??= Date.now());
  if (signal?.aborted) markCancelled();
  else signal?.addEventListener("abort", markCancelled, { once: true });
  let result: RunResult;
  let releaseFailure: Error | undefined;
  try {
    result = await execute();
  } finally {
    try {
      if (resources.launch) {
        await releaseLaunch(resources.launch, resources.owned, Math.min(RELEASE_MS, remainingMs(resources)));
      }
    } catch (error) {
      releaseFailure = error as Error;
    } finally {
      signal?.removeEventListener("abort", markCancelled);
    }
  }
  return releaseFailure
    ? withCleanupFailure(result, `Failed to clean up after the Windows launcher: ${releaseFailure.message}`)
    : result;
}

type Child = ChildProcessByStdio<Writable | null, Readable, Readable>;

interface ProcessOptions {
  command: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal | undefined;
  record?: string | undefined;
  pipeInput?: boolean;
  managed?: boolean;
  causedByCleanup?: CausedStatuses;
  setup(child: Child, marker: string, controls: { cancel(): void; isStopping(): boolean }): void;
  onCancel?(): void;
  onFinish?(): void;
}

interface Outcome {
  code: number | null;
  signal: NodeJS.Signals | null;
  launchError?: Error;
  terminationFailure?: Error | undefined;
}

export async function runOwnedProcess(options: ProcessOptions, resources: ProcessResources): Promise<Outcome> {
  const { signal, causedByCleanup } = options;
  if (options.managed && process.platform !== "win32") {
    try {
      await verifyUnixOwnership(signal);
    } catch (error) {
      return { code: null, signal: null, launchError: error as Error };
    }
  }
  return new Promise((resolve) => {
    const marker = randomUUID();
    let child: Child;
    try {
      signal?.throwIfAborted();
      const launch = (resources.launch = ownedLaunch(
        options.command,
        options.args,
        marker,
        options.record,
        options.managed,
      ));
      const spawnOptions = {
        cwd: options.cwd,
        env: { ...process.env, ...options.env, ...launch.env },
        shell: false,
        detached: process.platform !== "win32",
        ...(options.managed && { windowsHide: true }),
      };
      child = options.pipeInput
        ? spawn(launch.command, launch.args, { ...spawnOptions, stdio: ["pipe", "pipe", "pipe"] })
        : spawn(launch.command, launch.args, { ...spawnOptions, stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      resolve({ code: null, signal: null, launchError: error as Error });
      return;
    }
    const owned = (resources.owned = trackOwnership(child, marker, resources.launch?.scratch?.directory));
    let termination: Promise<Error | undefined> = Promise.resolve(undefined);
    let releaseTimer: NodeJS.Timeout | undefined;
    let channelsHeld = false;
    let closed = false;
    let spawned = false;
    let finished = false;
    let stopping = false;
    let signalFailure: Error | undefined;
    const finish = (outcome: Outcome) => {
      if (finished) return;
      finished = true;
      signal?.removeEventListener("abort", cancel);
      child.stdin?.destroy();
      options.onFinish?.();
      owned.stop();
      resolve(outcome);
    };
    const releaseChannelsAfterCleanup = () => {
      if (closed || isRunning(child)) return;
      void termination.then(() => {
        if (closed) return;
        // Channel grace is part of the cancellation deadline, not an addition to it.
        releaseTimer ??= setTimeout(
          () => {
            channelsHeld = true;
            child.stdout.destroy();
            child.stderr.destroy();
          },
          Math.min(CHANNEL_GRACE_MS, remainingMs(resources)),
        );
      });
    };
    const cancel = () => {
      if (stopping || finished) return;
      stopping = true;
      resources.cancelledAt ??= Date.now();
      options.onCancel?.();
      termination = terminateProcessTree(child, marker, owned, causedByCleanup).then(
        () => undefined,
        (error: Error) => error,
      );
      // A child that outlives cleanup may never close.
      void termination.then((terminationFailure) => {
        if (!terminationFailure || !isRunning(child)) return;
        child.stdout.destroy();
        child.stderr.destroy();
        child.unref();
        finish({ code: null, signal: null, terminationFailure });
      });
      releaseChannelsAfterCleanup();
    };

    child.on("spawn", () => {
      spawned = true;
    });
    child.on("error", (error) => {
      if (spawned) signalFailure ??= error;
      else finish({ code: null, signal: null, launchError: error });
    });
    child.on("exit", () => {
      child.stdin?.destroy();
      if (stopping) releaseChannelsAfterCleanup();
    });
    child.on("close", (code, exitSignal) => {
      closed = true;
      clearTimeout(releaseTimer);
      // A command can exit while descendants that closed their own channels are still running.
      if (options.managed && spawned) cancel();
      void termination.then((cleanupFailure) => {
        finish({
          code,
          signal: exitSignal,
          terminationFailure:
            cleanupFailure ??
            signalFailure ??
            (channelsHeld ? new Error("a command still held pi's output open after cleanup") : undefined),
        });
      });
    });
    options.setup(child, marker, { cancel, isStopping: () => stopping || finished });
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) cancel();
  });
}
