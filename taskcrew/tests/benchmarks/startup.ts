import { performance } from "node:perf_hooks";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { createAgentSessionRuntime, SessionManager } from "@earendil-works/pi-coding-agent";
import taskcrew from "../../index.js";
import { createTaskLifecycle } from "../../src/lifecycle.js";
import { createTaskBoard } from "../../src/tool.js";
import { localReply, messageText } from "../support/local-pi.js";
import { createOfflineSession } from "../support/offline-pi.js";
import type { ScenarioContext } from "./harness.js";
import { EXTENSION_MARKER, INSTRUCTIONS, setupLocalWorkload, TASK, WORKLOAD_TIMEOUT_MS } from "./local-workload.js";
import { assertSampleCount } from "./measure.js";
import type { ScenarioResult } from "./report.js";

interface Settings {
  samples: number;
  customInstructions: boolean;
  localExtension: boolean;
}

type DelegationEvents = { onSpawn: () => void; onRequest: () => void };
interface Parent {
  delegate(events: DelegationEvents): Promise<void>;
  close(): void | Promise<void>;
}
type StartParent = (context: ScenarioContext, settings: Settings) => Promise<Parent>;

async function prepareStartup(context: ScenarioContext, settings: Settings): Promise<StartParent> {
  let requestStarted: (() => void) | undefined;
  const requests = await setupLocalWorkload(context, settings, () => {
    const firstRequest = requestStarted;
    requestStarted = undefined;
    firstRequest?.();
  });
  return async ({ cwd, agentDir, signal }) => {
    const model = fauxProvider();
    const board = createTaskBoard();
    const lifecycle = createTaskLifecycle({ board });
    const runtime = await createAgentSessionRuntime(
      (options) => createOfflineSession(model, { ...options, extensions: [(pi) => taskcrew(pi, { lifecycle })] }),
      { cwd, agentDir, sessionManager: SessionManager.inMemory(cwd) },
    );
    const { session } = runtime;
    try {
      await session.bindExtensions({ mode: "rpc" });
      if (!session.getActiveToolNames().includes("subagent")) throw new Error("Synthetic parent has no subagent tool");
    } catch (error) {
      await runtime.dispose();
      throw error;
    }

    return {
      close: () => runtime.dispose(),
      async delegate({ onSpawn, onRequest }) {
        const callId = `synthetic-${board.lastNumber + 1}`;
        model.setResponses([
          fauxAssistantMessage([fauxToolCall("subagent", { ...TASK }, { id: callId })], { stopReason: "toolUse" }),
          fauxAssistantMessage("Done."),
        ]);
        const deadline = AbortSignal.any([signal, AbortSignal.timeout(WORKLOAD_TIMEOUT_MS)]);
        let aborting: Promise<void> | undefined;
        const abort = () => {
          aborting = session.abort();
          void aborting.catch(() => undefined);
        };
        const unsubscribe = board.subscribe((view) => {
          if (!view.dispatched) return;
          unsubscribe();
          onSpawn();
        });
        deadline.addEventListener("abort", abort, { once: true });
        requestStarted = onRequest;
        try {
          deadline.throwIfAborted();
          await session.prompt("Delegate the synthetic task.");
          deadline.throwIfAborted();
          const reply = session.messages.find(
            (message) => message.role === "toolResult" && message.toolCallId === callId,
          );
          const children = requests.splice(0);
          const system = children.flatMap((request) => messageText(request, "system")).join("\n");
          if (
            reply?.role !== "toolResult" ||
            reply.isError ||
            !reply.content.some((block) => block.type === "text" && block.text === localReply)
          ) {
            throw new Error("Synthetic parent did not receive the scripted reply");
          }
          if (
            children.length !== 1 ||
            system.includes(INSTRUCTIONS) !== settings.customInstructions ||
            system.includes(EXTENSION_MARKER) !== settings.localExtension
          ) {
            throw new Error("Synthetic child request did not match the startup variant");
          }
        } finally {
          requestStarted = undefined;
          unsubscribe();
          deadline.removeEventListener("abort", abort);
          await aborting;
        }
      },
    };
  };
}

export async function measureStartup(
  context: ScenarioContext,
  settings: Settings,
  { now = () => performance.now(), startParent }: { now?: () => number; startParent?: StartParent } = {},
): Promise<ScenarioResult> {
  const metrics = {
    parentStartup: [] as number[],
    firstDelegation: [] as number[],
    subsequentDelegation: [] as number[],
    spawnToRequest: [] as number[],
    requestToCompletion: [] as number[],
  };
  try {
    assertSampleCount(settings.samples);
    const open = startParent ?? (await prepareStartup(context, settings));
    for (let sample = 0; sample < settings.samples; sample++) {
      const started = now();
      const parent = await open(context, settings);
      try {
        metrics.parentStartup.push(now() - started);
        for (const key of ["firstDelegation", "subsequentDelegation"] as const) {
          let spawn: number | undefined;
          let request: number | undefined;
          const submitted = now();
          await parent.delegate({
            onSpawn: () => {
              spawn ??= now();
            },
            onRequest: () => {
              request ??= now();
            },
          });
          const completed = now();
          if (spawn === undefined || request === undefined)
            return { status: "incomplete", reason: "missing-timing-event" };
          metrics[key].push(completed - submitted);
          metrics.spawnToRequest.push(request - spawn);
          metrics.requestToCompletion.push(completed - request);
        }
      } finally {
        await parent.close();
      }
    }
    return { status: "success", metrics };
  } catch {
    return { status: "failed", reason: "execution-error" };
  }
}
