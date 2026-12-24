import { spawn, type ChildProcessByStdio } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { Readable } from "node:stream";
import { createEventParser } from "./events.js";
import { createExecutionState } from "./execution-state.js";
import {
  BUDGET_MS,
  isRunning,
  ownedLaunch,
  releaseLaunch,
  trackOwnership,
  until,
  type Launch,
  type Ownership,
} from "./process-ownership.js";
import { terminateProcessTree } from "./process-tree.js";
import type { ResolvedTask } from "./resolve.js";
import type { AgentDefinition, Progress, Usage } from "./types.js";

export interface PiInvocation {
  command: string;
  args: string[];
}

export interface RunOptions {
  agent: AgentDefinition;
  task: string;
  resolved: ResolvedTask;
  cwd: string;
  /** False if the parent session does not trust the project; a child left to decide would follow a saved decision. */
  projectTrusted?: boolean;
  signal?: AbortSignal;
  pi?: PiInvocation;
  /** Called after each chunk of the child's output and once it has ended, for display only. */
  onProgress?: (progress: Progress) => void;
}

export interface RunResult {
  status: "completed" | "failed" | "cancelled";
  /** The final reply, only for a completed run. */
  output?: string;
  /** Text of the reply in progress, or else of the last assistant message, of a run that did not complete. */
  partialOutput?: string;
  error?: string;
  usage: Usage;
}

const STDERR_LIMIT = 4000;
/** How long a cancelled run waits for output, once the child has exited and cleanup has finished, before closing channels a descendant still holds. */
const CHANNEL_GRACE_MS = 500;
/** How long a run waits for its own job helper to exit and the compiler files to go. */
const RELEASE_MS = 3000;
const HELD_CHANNEL = "a command still held pi's output open after cleanup";

/** Re-enters the running pi when the parent is a pi binary, otherwise relies on `pi` being on PATH. */
function currentPi(): PiInvocation {
  const script = process.argv[1];
  // Bun-compiled binaries report an embedded entry that existsSync resolves inside Bun, but node cannot run.
  const isBunVirtualScript =
    script !== undefined && /^(\/\$bunfs\/root\/|[A-Za-z]:[\\/]~BUN[\\/]root[\\/])/.test(script);
  if (script && !isBunVirtualScript && existsSync(script)) return { command: process.execPath, args: [script] };
  const isGenericRuntime = /^(node|bun)(\.exe)?$/.test(basename(process.execPath).toLowerCase());
  return isGenericRuntime ? { command: "pi", args: [] } : { command: process.execPath, args: [] };
}

function piArguments({ task, resolved, projectTrusted }: RunOptions, promptFile: string | undefined): string[] {
  return [
    "--mode",
    "json",
    "-p",
    "--no-session",
    "--no-extensions",
    "--no-mcp",
    "--no-skills",
    "--no-prompt-templates",
    ...(projectTrusted === false ? ["--no-approve"] : []),
    ...(resolved.model ? ["--model", resolved.model] : []),
    ...(resolved.thinkingLevel ? ["--thinking", resolved.thinkingLevel] : []),
    ...(resolved.tools.length > 0 ? ["--tools", resolved.tools.join(",")] : ["--no-tools"]),
    ...(promptFile ? ["--append-system-prompt", promptFile] : []),
    `Task: ${task}`,
  ];
}

interface Outcome {
  code: number | null;
  signal: NodeJS.Signals | null;
  launchError?: Error;
  /** Set when cancellation could not stop the child's descendant commands. */
  terminationFailure?: Error | undefined;
}

interface Resources {
  /** The private directory holding the agent instructions. */
  promptDir?: string;
  /** Settles once storing the instructions has finished, whether or not it worked. */
  storing?: Promise<void>;
  /** When the signal aborted, in any stage of the run; removing `promptDir` shares its deadline. */
  cancelledAt?: number;
  abandoned?: boolean;
  launch?: Launch;
  owned?: Ownership;
}

/** What is left of the cancellation deadline, all of it for a run that is not cancelled. */
const remainingMs = ({ cancelledAt = Date.now() }: Resources) => Math.max(0, cancelledAt + BUDGET_MS - Date.now());

/**
 * A removal already submitted cannot be cancelled, so a stalled one is abandoned, never retried. A removal still
 * waiting for storing to settle when the deadline passes is never started. Cancellation stops storing from starting
 * another write.
 */
async function removeInstructions(resources: Resources, signal?: AbortSignal): Promise<Error | undefined> {
  const { storing } = resources;
  if (!storing) return undefined;
  const removal = storing
    .then(() =>
      resources.promptDir && !resources.abandoned
        ? rm(resources.promptDir, { recursive: true, force: true })
        : undefined,
    )
    .then(
      () => undefined,
      (error: Error) => error,
    );
  let timer: NodeJS.Timeout | undefined;
  let expire!: (error: Error) => void;
  const expired = new Promise<Error>((resolve) => (expire = resolve));
  const arm = () => {
    timer = setTimeout(() => {
      resources.abandoned = true;
      expire(new Error("the removal did not finish within the cancellation deadline"));
    }, remainingMs(resources));
  };
  if (resources.cancelledAt !== undefined) arm();
  else signal?.addEventListener("abort", arm, { once: true });
  return Promise.race([removal, expired]).finally(() => {
    clearTimeout(timer);
    signal?.removeEventListener("abort", arm);
  });
}

function withCleanupFailure(result: RunResult, warning: string): RunResult {
  const partialOutput = result.output ?? result.partialOutput;
  return {
    status: "failed",
    error: result.error ? `${result.error}\n${warning}` : warning,
    usage: result.usage,
    ...(partialOutput ? { partialOutput } : {}),
  };
}

export async function runAgent(options: RunOptions): Promise<RunResult> {
  const { signal } = options;
  const resources: Resources = {};
  const markCancelled = () => (resources.cancelledAt ??= Date.now());
  if (signal?.aborted) markCancelled();
  else signal?.addEventListener("abort", markCancelled, { once: true });
  let result: RunResult;
  let removalFailure: Error | undefined;
  let releaseFailure: Error | undefined;
  try {
    result = await execute(options, resources);
  } finally {
    [removalFailure, releaseFailure] = await Promise.all([
      removeInstructions(resources, signal),
      resources.launch &&
        releaseLaunch(resources.launch, resources.owned, Math.min(RELEASE_MS, remainingMs(resources))).then(
          () => undefined,
          (error: Error) => error,
        ),
    ]);
    signal?.removeEventListener("abort", markCancelled);
  }
  if (removalFailure) {
    result = withCleanupFailure(
      result,
      `Failed to remove the private directory; temporary instructions may remain on disk: ${removalFailure.message}`,
    );
  }
  if (releaseFailure) {
    result = withCleanupFailure(result, `Failed to clean up after the Windows launcher: ${releaseFailure.message}`);
  }
  return result;
}

async function execute(options: RunOptions, resources: Resources): Promise<RunResult> {
  const { agent, cwd, signal, pi = currentPi() } = options;
  const state = createExecutionState();
  if (signal?.aborted) return { status: "cancelled", usage: state.usage() };

  let promptFile: string | undefined;
  if (agent.instructions.trim()) {
    const storing = (async () => {
      resources.promptDir = await mkdtemp(join(tmpdir(), "pi-subagent-"));
      signal?.throwIfAborted();
      const file = join(resources.promptDir, "instructions.md");
      await writeFile(file, agent.instructions, { mode: 0o600, signal });
      return file;
    })();
    resources.storing = storing.then(
      () => undefined,
      () => undefined,
    );
    try {
      promptFile = await (signal ? until(storing, signal) : storing);
    } catch (error) {
      if (signal?.aborted) return { status: "cancelled", usage: state.usage() };
      return {
        status: "failed",
        error: `Failed to store the agent instructions: ${(error as Error).message}`,
        usage: state.usage(),
      };
    }
  }

  let stderr = "";
  let launchFailureCode: number | undefined;
  const reportProgress = () => {
    const reportedThinkingLevel = state.reportedThinkingLevel();
    options.onProgress?.({
      usage: state.usage(),
      output: state.partialText() ?? "",
      tools: state.tools(),
      ...(reportedThinkingLevel && { reportedThinkingLevel }),
    });
  };

  const outcome = await new Promise<Outcome>((resolve) => {
    const parser = createEventParser();
    const marker = randomUUID();
    let child: ChildProcessByStdio<null, Readable, Readable>;
    try {
      const launch = (resources.launch = ownedLaunch(
        pi.command,
        [...pi.args, ...piArguments(options, promptFile)],
        marker,
      ));
      launchFailureCode = launch.launchFailureCode;
      child = spawn(launch.command, launch.args, {
        cwd,
        env: { ...process.env, ...launch.env },
        shell: false,
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (launchError) {
      resolve({ code: null, signal: null, launchError: launchError as Error });
      return;
    }
    const owned = (resources.owned = trackOwnership(child, marker));
    let termination: Promise<Error | undefined> = Promise.resolve(undefined);
    let releaseTimer: NodeJS.Timeout | undefined;
    let channelsHeld = false;
    let closed = false;
    let spawned = false;
    let signalFailure: Error | undefined;
    const releaseChannelsAfterCleanup = () => {
      if (isRunning(child)) return;
      void termination.then(() => {
        if (closed) return;
        // The grace period is part of the cancellation deadline, not an addition to it.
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
      termination = terminateProcessTree(child, marker, owned).then(
        () => undefined,
        (error: Error) => error,
      );
      // A child that outlives cleanup may never close, so the failure cannot wait for it.
      void termination.then((cleanupFailure) => {
        if (!cleanupFailure || !isRunning(child)) return;
        child.stdout.destroy();
        child.stderr.destroy();
        owned.stop();
        resolve({ code: null, signal: null, terminationFailure: cleanupFailure });
      });
      releaseChannelsAfterCleanup();
    };

    child.stdout.on("data", (chunk: Buffer) => {
      state.apply(parser.write(chunk));
      reportProgress();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-STDERR_LIMIT);
    });
    child.on("spawn", () => {
      spawned = true;
    });
    child.on("error", (error) => {
      if (spawned) {
        signalFailure ??= error;
        return;
      }
      owned.stop();
      resolve({ code: null, signal: null, launchError: error });
    });
    child.on("exit", () => {
      if (signal?.aborted) releaseChannelsAfterCleanup();
    });
    // The child can close before termination of its descendants finishes, so both must complete. The job stays
    // queryable until then.
    child.on("close", (code, exitSignal) => {
      closed = true;
      clearTimeout(releaseTimer);
      signal?.removeEventListener("abort", cancel);
      state.apply(parser.end());
      void termination.then((cleanupFailure) => {
        owned.stop();
        resolve({
          code,
          signal: exitSignal,
          terminationFailure: cleanupFailure ?? signalFailure ?? (channelsHeld ? new Error(HELD_CHANNEL) : undefined),
        });
      });
    });

    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) cancel();
  });
  // A last record without a line end is only read when the child closes. A child that closes later is not reported.
  reportProgress();

  const partialText = state.partialText();
  const partialOutput = partialText ? { partialOutput: partialText } : {};
  const failed = (message: string): RunResult => ({
    status: "failed",
    error: stderr.trim() ? `${message}\n${stderr.trim()}` : message,
    usage: state.usage(),
    ...partialOutput,
  });

  if (signal?.aborted) {
    return outcome.terminationFailure
      ? failed(
          `Cancellation could not confirm that pi's commands stopped; they may still be running: ${outcome.terminationFailure.message}`,
        )
      : { status: "cancelled", usage: state.usage(), ...partialOutput };
  }
  if (outcome.launchError) return failed(`Failed to launch pi: ${outcome.launchError.message}`);
  if (outcome.code !== null && outcome.code === launchFailureCode) {
    return { status: "failed", error: stderr.trim() || "Failed to launch pi", usage: state.usage() };
  }
  if (outcome.signal) return failed(`pi was terminated by signal ${outcome.signal}`);
  if (outcome.code !== 0) return failed(`pi exited with code ${outcome.code}`);
  const reply = state.result();
  if ("error" in reply) return failed(reply.error);
  return { status: "completed", output: reply.output, usage: state.usage() };
}
