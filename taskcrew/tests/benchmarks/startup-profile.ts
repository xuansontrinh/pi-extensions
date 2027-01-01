import type { ChildProcess } from "node:child_process";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { runAgent } from "../../src/runner.js";
import { localReply, messageText, writeSystemPromptExtension } from "../support/local-pi.js";
import { setScopedEnv } from "../support/scoped-env.js";
import { cleanScenario, openScenario } from "./harness.js";
import {
  EXTENSION_MARKER,
  INSTRUCTIONS,
  matchesStartupPromptMarkers,
  setupLocalPi,
  TASK,
  WORKLOAD_TIMEOUT_MS,
} from "./local-workload.js";
import { assertSampleCount } from "./measure.js";
import type { ScenarioResult } from "./report.js";

const variants = ["startup", "startup-instructions", "startup-local-extension"] as const;
type Variant = (typeof variants)[number];

interface Sample {
  spawnedAt?: number;
  requestedAt?: number;
  diagnostics: string;
  systemPrompt: string;
  reply: string;
  cleanup: () => void | Promise<void>;
}

type RunSample = (variant: Variant, index: number) => Promise<Sample>;
type Result =
  | Exclude<ScenarioResult, { status: "success" }>
  | {
      status: "success";
      metrics: { spawnToRequest: number; piMain: number; unattributed: number; checkpoints: Record<string, number> };
    };

class CleanupError extends Error {}

async function runStartupSample(variant: Variant): Promise<Sample> {
  const cleanups: Sample["cleanup"][] = [];
  const onCleanup = (cleanup: Sample["cleanup"]) => void cleanups.push(cleanup);
  let childClosed = true;
  const cleanup = async () => {
    if (!(await cleanScenario(cleanups))) throw new CleanupError();
  };
  try {
    const context = await openScenario(AbortSignal.timeout(WORKLOAD_TIMEOUT_MS), (remove) => {
      onCleanup(() => {
        if (!childClosed) throw new CleanupError();
        return remove();
      });
    });
    let requestedAt: number | undefined;
    const local = await setupLocalPi({ ...context, onCleanup }, () => {
      requestedAt ??= performance.now();
    });
    const extension =
      variant === "startup-local-extension" &&
      (await writeSystemPromptExtension(context.cwd, "local.mjs", EXTENSION_MARKER));
    if (process.platform === "win32") setScopedEnv("LOCALAPPDATA", context.agentDir, onCleanup);
    setScopedEnv("PI_TIMING", "1", onCleanup);
    let spawnedAt: number | undefined;
    let diagnostics = "";
    let spawning: ChildProcess | undefined;
    const observeChild = (message: unknown) => {
      const { process: child } = message as { process: ChildProcess };
      child.once("spawn", () => {
        spawning = child;
      });
    };
    // Pair stderr with TaskCrew's dispatch callback on the same spawn event, rather than with other helpers it launches.
    subscribe("child_process", observeChild);
    try {
      const result = await runAgent({
        ...local.options,
        agent: {
          ...local.options.agent,
          name: TASK.agent,
          filePath: join(context.agentDir, "agents", `${TASK.agent}.md`),
          instructions: variant === "startup-instructions" ? INSTRUCTIONS : "",
          ...(extension && { extensions: [extension] }),
        },
        task: TASK.task,
        agentDir: context.agentDir,
        signal: context.signal,
        onStart() {
          spawnedAt = performance.now();
          if (spawning) {
            childClosed = false;
            spawning.once("close", () => (childClosed = true));
            spawning.stderr?.on("data", (chunk: string) => (diagnostics += chunk));
          }
        },
      });
      if (!childClosed) throw new CleanupError();
      if (result.status !== "completed") throw new Error("Startup sample did not complete");
      const [request] = local.requests;
      return {
        ...(spawnedAt !== undefined && { spawnedAt }),
        ...(requestedAt !== undefined && { requestedAt }),
        diagnostics,
        systemPrompt: local.requests.length === 1 && request ? messageText(request, "system").join("\n") : "",
        reply: result.output ?? "",
        cleanup,
      };
    } finally {
      unsubscribe("child_process", observeChild);
    }
  } catch (error) {
    await cleanup();
    throw error;
  }
}

const mainCheckpoints = [
  "parseArgs",
  "runMigrations",
  "createSessionManager",
  "createRuntime",
  "createAgentSessionRuntime",
  "readPipedStdin",
  "prepareInitialMessage",
  "initTheme",
  "resolveModelScope",
  "createAgentSession",
] as const;

function timingGroup(lines: string[], namespace: "main" | "extensions") {
  const header = `--- Startup Timings: ${namespace} ---`;
  const start = lines.indexOf(header);
  if (start < 0) return { status: "missing" } as const;
  if (lines.lastIndexOf(header) !== start) return { status: "invalid" } as const;
  const intervals = new Map<string, number>();
  let sum = 0;
  for (let i = start + 1; i < lines.length; i++) {
    const match = /^  (.+): (\d+)ms$/.exec(lines[i]!);
    if (!match) break;
    const label = match[1]!;
    const duration = Number(match[2]);
    if (!Number.isSafeInteger(duration) || intervals.has(label)) break;
    if (label === "TOTAL") {
      if (intervals.size && duration === sum && /^-{3,}$/.test(lines[i + 1] ?? "")) {
        return { status: "valid", total: duration, intervals } as const;
      }
      break;
    }
    intervals.set(label, duration);
    sum += duration;
  }
  return { status: "invalid" } as const;
}

function sampleResult(variant: Variant, { spawnedAt, requestedAt, diagnostics, systemPrompt, reply }: Sample): Result {
  if (
    !systemPrompt.trim() ||
    !matchesStartupPromptMarkers(systemPrompt, {
      customInstructions: variant === "startup-instructions",
      localExtension: variant === "startup-local-extension",
    }) ||
    reply !== localReply
  ) {
    return { status: "failed", reason: "invalid-outcome" };
  }
  const lines = diagnostics.split(/\r?\n/);
  const main = timingGroup(lines, "main");
  const extensions = timingGroup(lines, "extensions");
  if (
    spawnedAt === undefined ||
    requestedAt === undefined ||
    main.status === "missing" ||
    (variant !== "startup" && extensions.status === "missing")
  ) {
    return { status: "incomplete", reason: "missing-timing-event" };
  }
  const spawnToRequest = requestedAt - spawnedAt;
  if (
    main.status === "invalid" ||
    extensions.status === "invalid" ||
    !Number.isFinite(spawnToRequest) ||
    spawnedAt < 0 ||
    spawnToRequest < main.total ||
    (extensions.status === "valid" && spawnToRequest < extensions.total)
  ) {
    return { status: "incomplete", reason: "invalid-measurements" };
  }
  const checkpoints: Record<string, number> = {};
  for (const label of mainCheckpoints) {
    const duration = main.intervals.get(label);
    if (duration === undefined) return { status: "incomplete", reason: "missing-timing-event" };
    checkpoints[label] = duration;
  }
  if (extensions.status === "valid") {
    for (const [label, duration] of extensions.intervals) {
      const safeLabel = label.endsWith(" module import")
        ? "extensionModuleImport"
        : label.endsWith(" factory")
          ? "extensionFactory"
          : undefined;
      if (!safeLabel || Object.hasOwn(checkpoints, safeLabel)) {
        return { status: "incomplete", reason: "invalid-measurements" };
      }
      checkpoints[safeLabel] = duration;
    }
    if (!("extensionModuleImport" in checkpoints) || !("extensionFactory" in checkpoints)) {
      return { status: "incomplete", reason: "missing-timing-event" };
    }
  }
  return {
    status: "success",
    metrics: { spawnToRequest, piMain: main.total, unattributed: spawnToRequest - main.total, checkpoints },
  };
}

async function profileSample(runSample: RunSample, scenario: Variant, index: number): Promise<Result> {
  let sample: Sample;
  try {
    sample = await runSample(scenario, index);
  } catch (error) {
    return { status: "failed", reason: error instanceof CleanupError ? "cleanup-error" : "execution-error" };
  }
  try {
    await sample.cleanup();
  } catch {
    return { status: "failed", reason: "cleanup-error" };
  }
  return sampleResult(scenario, sample);
}

export async function profileStartup({
  samples,
  runSample = runStartupSample,
}: {
  samples: number;
  runSample?: RunSample;
}) {
  assertSampleCount(samples);
  const results: ({ scenario: Variant; index: number } & Result)[] = [];
  for (const scenario of variants) {
    for (let index = 0; index < samples; index++) {
      results.push({ scenario, index, ...(await profileSample(runSample, scenario, index)) });
    }
  }
  return { unit: "ms" as const, results };
}
