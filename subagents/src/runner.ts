import { spawn, type ChildProcessByStdio } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { basename } from "node:path";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { createEventParser } from "./events.js";
import { createExecutionState } from "./execution-state.js";
import { INSTRUCTION_FAILURE_EXIT_CODE, INSTRUCTION_FRAME, INSTRUCTIONS_READY } from "./instruction-pipe.js";
import {
  BUDGET_MS,
  isRunning,
  ownedLaunch,
  releaseLaunch,
  trackOwnership,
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
/** How long a run waits for its own job helper to exit and the scratch files to go. */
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

const instructionReceiver = fileURLToPath(new URL("./instruction-receiver.ts", import.meta.url));

function piArguments({ task, resolved, projectTrusted }: RunOptions, privateInstructions: boolean): string[] {
  return [
    "--mode",
    privateInstructions ? "rpc" : "json",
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
    ...(privateInstructions ? ["--extension", instructionReceiver, "--append-system-prompt", ""] : [`Task: ${task}`]),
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
  cancelledAt?: number;
  launch?: Launch;
  owned?: Ownership;
}

/** What is left of the cancellation deadline, all of it for a run that is not cancelled. */
const remainingMs = ({ cancelledAt = Date.now() }: Resources) => Math.max(0, cancelledAt + BUDGET_MS - Date.now());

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
  let releaseFailure: Error | undefined;
  try {
    result = await execute(options, resources);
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
  if (releaseFailure) {
    result = withCleanupFailure(result, `Failed to clean up after the Windows launcher: ${releaseFailure.message}`);
  }
  return result;
}

async function execute(options: RunOptions, resources: Resources): Promise<RunResult> {
  const { agent, cwd, signal, pi = currentPi() } = options;
  const state = createExecutionState();
  if (signal?.aborted) return { status: "cancelled", usage: state.usage() };

  const privateInstructions = agent.instructions.trim() !== "";
  let instructionsReady = false;
  let inputFailure: string | undefined;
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
    const marker = randomUUID();
    let child: ChildProcessByStdio<Writable | null, Readable, Readable>;
    try {
      const launch = (resources.launch = ownedLaunch(
        pi.command,
        [...pi.args, ...piArguments(options, privateInstructions)],
        marker,
      ));
      launchFailureCode = launch.launchFailureCode;
      const spawnOptions = {
        cwd,
        env: { ...process.env, ...launch.env },
        shell: false,
        detached: process.platform !== "win32",
      };
      child = privateInstructions
        ? spawn(launch.command, launch.args, { ...spawnOptions, stdio: ["pipe", "pipe", "pipe"] })
        : spawn(launch.command, launch.args, { ...spawnOptions, stdio: ["ignore", "pipe", "pipe"] });
    } catch (launchError) {
      resolve({ code: null, signal: null, launchError: launchError as Error });
      return;
    }
    const input = child.stdin;
    const parser = createEventParser(
      input
        ? (record) => {
            if (input.destroyed || input.writableEnded || signal?.aborted) return;
            if (
              record.type === "entry_appended" &&
              record.entry?.customType === INSTRUCTIONS_READY &&
              record.entry.data === marker &&
              !instructionsReady
            ) {
              instructionsReady = true;
              input.write(`${JSON.stringify({ type: "prompt", id: marker, message: `Task: ${options.task}` })}\n`);
            } else if (!instructionsReady && record.type === "extension_error") {
              inputFailure = "The instruction receiver failed before confirming delivery";
              if (typeof record.error === "string") inputFailure += `: ${record.error}`;
              input.end();
            } else if (record.type === "response" && record.id === marker && record.success === false) {
              if (instructionsReady && record.command === "prompt" && typeof record.error === "string") {
                inputFailure = record.error;
              }
              input.end();
            }
          }
        : undefined,
    );
    input?.on("error", (error: Error) => {
      inputFailure ??= `The instruction pipe failed: ${error.message}`;
    });
    const owned = (resources.owned = trackOwnership(child, marker, resources.launch?.scratch?.directory));
    let termination: Promise<Error | undefined> = Promise.resolve(undefined);
    let releaseTimer: NodeJS.Timeout | undefined;
    let channelsHeld = false;
    let closed = false;
    let spawned = false;
    let finished = false;
    let signalFailure: Error | undefined;
    const finish = (outcome: Outcome) => {
      if (finished) return;
      finished = true;
      input?.destroy();
      state.apply(parser.end());
      owned.stop();
      resolve(outcome);
    };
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
      // EOF can make an acknowledged child exit before cleanup can find its descendants.
      if (!instructionsReady) input?.destroy();
      termination = terminateProcessTree(child, marker, owned).then(
        () => undefined,
        (error: Error) => error,
      );
      // A child that outlives cleanup may never close, so the failure cannot wait for it.
      void termination.then((cleanupFailure) => {
        if (!cleanupFailure || !isRunning(child)) return;
        child.stdout.destroy();
        child.stderr.destroy();
        finish({ code: null, signal: null, terminationFailure: cleanupFailure });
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
      finish({ code: null, signal: null, launchError: error });
    });
    child.on("exit", () => {
      input?.destroy();
      if (signal?.aborted) releaseChannelsAfterCleanup();
    });
    // The child can close before termination of its descendants finishes, so both must complete. The job stays
    // queryable until then.
    child.on("close", (code, exitSignal) => {
      closed = true;
      clearTimeout(releaseTimer);
      signal?.removeEventListener("abort", cancel);
      void termination.then((cleanupFailure) => {
        finish({
          code,
          signal: exitSignal,
          terminationFailure: cleanupFailure ?? signalFailure ?? (channelsHeld ? new Error(HELD_CHANNEL) : undefined),
        });
      });
    });

    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) cancel();
    else input?.write(`${JSON.stringify({ type: INSTRUCTION_FRAME, id: marker, instructions: agent.instructions })}\n`);
  });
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
  if (privateInstructions && outcome.code === INSTRUCTION_FAILURE_EXIT_CODE) {
    return failed("The instruction receiver could not install the system instructions");
  }
  if (outcome.code !== 0) return failed(`pi exited with code ${outcome.code}`);
  if (inputFailure) return failed(inputFailure);
  if (privateInstructions && !instructionsReady)
    return failed("Pi did not confirm delivery of the system instructions");
  const reply = state.result();
  if ("error" in reply) return failed(reply.error);
  return { status: "completed", output: reply.output, usage: state.usage() };
}
