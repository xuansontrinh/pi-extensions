import { spawn, type ChildProcessByStdio } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { basename } from "node:path";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { createEventParser } from "./events.js";
import { createExecutionState } from "./execution-state.js";
import { isRemoteExtensionSource, resolveAgentExtensions } from "./extensions.js";
import type { HistorySession, HistoryStore } from "./history.js";
import { INSTRUCTION_FAILURE_EXIT_CODE, INSTRUCTION_FRAME, INSTRUCTIONS_READY } from "./instruction-pipe.js";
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
import { terminateProcessTree, type CausedStatuses } from "./process-tree.js";
import type { ResolvedTask } from "./resolve.js";
import { createScheduler, type Scheduler } from "./scheduler.js";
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
  agentDir?: string;
  /** False if the parent session does not trust the project; a child left to decide would follow a saved decision. */
  projectTrusted?: boolean;
  signal?: AbortSignal;
  pi?: PiInvocation;
  /** Where the child saves its session. Without one, or if it gives no session, the child saves nothing. */
  history?: HistoryStore;
  /** Called once the run is admitted, before resolving extensions or spawning Pi. */
  onStart?: () => void;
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

function piArguments(
  { task, resolved, projectTrusted }: RunOptions,
  privateInstructions: boolean,
  extensionPaths: string[],
  session: HistorySession | undefined,
): string[] {
  return [
    "--mode",
    privateInstructions ? "rpc" : "json",
    "-p",
    ...(session ? ["--session", session.file] : ["--no-session"]),
    "--no-extensions",
    "--no-mcp",
    "--no-skills",
    "--no-prompt-templates",
    ...(projectTrusted === false ? ["--no-approve"] : []),
    ...(resolved.model ? ["--model", resolved.model] : []),
    ...(resolved.thinkingLevel ? ["--thinking", resolved.thinkingLevel] : []),
    ...(resolved.tools.length > 0 ? ["--tools", resolved.tools.join(",")] : ["--no-tools"]),
    // Load the receiver first so later prompt hooks see the agent's instructions.
    ...(privateInstructions ? ["--extension", instructionReceiver, "--append-system-prompt", ""] : []),
    ...extensionPaths.flatMap((path) => ["--extension", path]),
    ...(privateInstructions ? [] : [`Task: ${task}`]),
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
  resolvingExtensions?: boolean;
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

// A native installer can outlive a reload and still write to Pi's shared cache.
const packageRunsKey = Symbol.for("pi-subagents.packageRuns");
const processScope = globalThis as typeof globalThis & { [packageRunsKey]?: Scheduler };
const packageRuns = (processScope[packageRunsKey] ??= createScheduler({ maxConcurrency: 1 }));

export async function runAgent(options: RunOptions): Promise<RunResult> {
  const { agent, signal } = options;
  if (!agent.extensions?.length) return runWithCleanup(options);
  const resources: Resources = {};
  const run = () => runWithCleanup(options, resources);
  const running = agent.extensions.some(isRemoteExtensionSource) ? packageRuns.schedule(run, signal) : run();
  if (!signal) return running;

  const deadline = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const startDeadline = () => {
    if (!resources.resolvingExtensions) return;
    resources.cancelledAt ??= Date.now();
    timer = setTimeout(() => deadline.abort(), remainingMs(resources));
  };
  if (signal.aborted) startDeadline();
  else signal.addEventListener("abort", startDeadline, { once: true });
  try {
    // Bound the caller's wait, not the scheduled work that owns the cache.
    return await until(running, deadline.signal);
  } catch (error) {
    const usage = createExecutionState().usage();
    if (deadline.signal.aborted) {
      return {
        status: "failed",
        error: `Cancellation could not confirm that extension resolution for agent "${agent.name}" stopped; Pi's installer commands may still be running.`,
        usage,
      };
    }
    if (!signal.aborted) throw error;
    return { status: "cancelled", usage };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", startDeadline);
  }
}

async function runWithCleanup(options: RunOptions, resources: Resources = {}): Promise<RunResult> {
  const { signal } = options;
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
  options.onStart?.();
  let extensionPaths: string[] = [];
  if (agent.extensions?.length) {
    resources.resolvingExtensions = true;
    try {
      extensionPaths = await resolveAgentExtensions({
        agent,
        cwd,
        agentDir: options.agentDir ?? getAgentDir(),
        ...(signal && { signal }),
      });
    } catch (error) {
      return signal?.aborted
        ? { status: "cancelled", usage: state.usage() }
        : { status: "failed", error: (error as Error).message, usage: state.usage() };
    } finally {
      resources.resolvingExtensions = false;
    }
    if (signal?.aborted) return { status: "cancelled", usage: state.usage() };
  }
  let session: HistorySession | undefined;
  if (options.history) {
    session = await options.history.startSession(signal);
    if (signal?.aborted) {
      await session?.complete();
      return { status: "cancelled", usage: state.usage() };
    }
  }

  const privateInstructions = agent.instructions.trim() !== "";
  let instructionsReady = false;
  let promptHandled = false;
  let inputFailure: string | undefined;
  const causedByCleanup: CausedStatuses = new Set();
  let dialogFailure: string | undefined;
  let stderr = "";
  let loadFailure: string | undefined;
  let launchFailureCode: number | undefined;
  const reportProgress = (isOver = false) => {
    const reportedThinkingLevel = state.reportedThinkingLevel();
    const lastTool = state.lastTool();
    options.onProgress?.({
      usage: state.usage(),
      output: state.partialText() ?? "",
      tools: state.tools({ isOver }),
      toolCount: state.toolCount(),
      ...(lastTool && { lastTool }),
      ...(reportedThinkingLevel && { reportedThinkingLevel }),
    });
  };

  const outcome = await new Promise<Outcome>((resolve) => {
    const marker = randomUUID();
    let child: ChildProcessByStdio<Writable | null, Readable, Readable>;
    try {
      const launch = (resources.launch = ownedLaunch(
        pi.command,
        [...pi.args, ...piArguments(options, privateInstructions, extensionPaths, session)],
        marker,
        session?.record,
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
    // On Windows this is the pid of the launcher.
    if (child.pid !== undefined && process.platform !== "win32") session?.usedBy(child.pid);
    const input = child.stdin;
    const parser = createEventParser(
      input
        ? (record) => {
            if (stopping) return;
            if (
              record.type === "extension_ui_request" &&
              ["confirm", "select", "input", "editor"].includes(record.method)
            ) {
              dialogFailure = `Agent "${agent.name}" requested an interactive ${record.method} dialog. Use extensions that can run unattended.`;
              if (!finished) cancel();
              return;
            }
            if (input.destroyed || input.writableEnded) return;
            if (
              record.type === "entry_appended" &&
              record.entry?.customType === INSTRUCTIONS_READY &&
              record.entry.data === marker &&
              !instructionsReady
            ) {
              instructionsReady = true;
              input.write(`${JSON.stringify({ type: "prompt", id: marker, message: `Task: ${options.task}` })}\n`);
            } else if (!instructionsReady && record.type === "extension_error") {
              inputFailure =
                typeof record.extensionPath === "string" && record.extensionPath !== instructionReceiver
                  ? `Extension "${record.extensionPath}" failed during startup`
                  : "The instruction receiver failed before confirming delivery";
              if (typeof record.error === "string") inputFailure += `: ${record.error}`;
              input.end();
            } else if (record.type === "response" && record.id === marker) {
              if (record.success === false) {
                if (instructionsReady && record.command === "prompt" && typeof record.error === "string") {
                  inputFailure = record.error;
                }
                input.end();
              } else if (
                instructionsReady &&
                record.command === "prompt" &&
                record.success === true &&
                record.data?.disposition === "handled"
              ) {
                // A handled prompt does not start a run, so there may be no agent_settled to shut Pi down.
                promptHandled = true;
                input.end();
              }
            }
          }
        : undefined,
    );
    input?.on("error", (error: Error) => {
      inputFailure ??= `The instruction pipe failed: ${error.message}`;
      if (!finished) cancel();
    });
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
      input?.destroy();
      state.apply(parser.end(), Date.now());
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
      if (stopping) return;
      stopping = true;
      resources.cancelledAt ??= Date.now();
      // EOF can make an acknowledged child exit before cleanup can find its descendants.
      if (!instructionsReady) input?.destroy();
      termination = terminateProcessTree(child, marker, owned, causedByCleanup).then(
        () => undefined,
        (error: Error) => error,
      );
      // A child that outlives cleanup may never close, so the failure cannot wait for it.
      void termination.then((cleanupFailure) => {
        if (!cleanupFailure || !isRunning(child)) return;
        child.stdout.destroy();
        child.stderr.destroy();
        child.unref();
        finish({ code: null, signal: null, terminationFailure: cleanupFailure });
      });
      releaseChannelsAfterCleanup();
    };

    child.stdout.on("data", (chunk: Buffer) => {
      state.apply(parser.write(chunk), Date.now());
      reportProgress();
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      const buffered = stderr + chunk;
      if (extensionPaths.length && !loadFailure) {
        const start = buffered.indexOf('Failed to load extension "');
        if (start !== -1) {
          const line = buffered.slice(start, start + STDERR_LIMIT);
          const end = line.indexOf("\n");
          if (end !== -1) loadFailure = line.slice(0, end).trimEnd();
          else if (line.length === STDERR_LIMIT) loadFailure = line.trimEnd();
        }
      }
      stderr = buffered.slice(-STDERR_LIMIT);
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
      if (stopping) releaseChannelsAfterCleanup();
    });
    // The child can close before termination of its descendants finishes, so both must complete. The job stays
    // queryable until then.
    child.on("close", (code, exitSignal) => {
      closed = true;
      clearTimeout(releaseTimer);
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
  reportProgress(true);
  // A child that outlived cleanup has no exit status.
  const exitStatus = outcome.signal ?? outcome.code;
  // On Windows this is the launcher's status, and the child Pi can outlive the launcher if cleanup failed.
  const mayStillWrite = exitStatus === null || (process.platform === "win32" && outcome.terminationFailure);
  if (!mayStillWrite || outcome.launchError) await session?.complete();

  const partialText = state.partialText();
  const partialOutput = partialText ? { partialOutput: partialText } : {};
  const { terminationFailure } = outcome;
  const failed = (message: string): RunResult => {
    const result: RunResult = {
      status: "failed",
      error: stderr.trim() ? `${message}\n${stderr.trim()}` : message,
      usage: state.usage(),
      ...partialOutput,
    };
    return terminationFailure && !signal?.aborted
      ? withCleanupFailure(
          result,
          `Could not confirm that pi's commands stopped; they may still be running: ${terminationFailure.message}`,
        )
      : result;
  };

  if (signal?.aborted) {
    return terminationFailure
      ? failed(
          `Cancellation could not confirm that pi's commands stopped; they may still be running: ${terminationFailure.message}`,
        )
      : { status: "cancelled", usage: state.usage(), ...partialOutput };
  }
  if (outcome.launchError) return failed(`Failed to launch pi: ${outcome.launchError.message}`);
  if (outcome.code !== null && outcome.code === launchFailureCode) {
    return { status: "failed", error: stderr.trim() || "Failed to launch pi", usage: state.usage() };
  }
  if (dialogFailure) return failed(dialogFailure);
  const lostLoadFailure = loadFailure && !stderr.includes(loadFailure) ? loadFailure : undefined;
  if (inputFailure && lostLoadFailure) inputFailure += `\n${lostLoadFailure}`;
  if (inputFailure && (exitStatus === null || causedByCleanup.has(exitStatus))) return failed(inputFailure);
  if (outcome.signal) return failed(`pi was terminated by signal ${outcome.signal}`);
  if (privateInstructions && outcome.code === INSTRUCTION_FAILURE_EXIT_CODE) {
    return failed("The instruction receiver could not install the system instructions");
  }
  if (outcome.code !== 0) return failed(lostLoadFailure ?? `pi exited with code ${outcome.code}`);
  if (inputFailure) return failed(inputFailure);
  if (privateInstructions && !instructionsReady)
    return failed("Pi did not confirm delivery of the system instructions");
  const reply = state.result();
  if ("error" in reply) {
    return failed(
      promptHandled ? `Agent "${agent.name}" handled the task prompt without producing a reply` : reply.error,
    );
  }
  return { status: "completed", output: reply.output, usage: state.usage() };
}
