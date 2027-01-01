import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isRecord } from "./events.js";
import type { TaskLifecycle } from "./lifecycle.js";
import { RUN_MARKER_VARIABLE } from "./process-ownership.js";
import { isTaskNumber } from "./verification.js";

const CONTROL_TOOL = "taskcrew_control";
const PARAMETERS = {
  type: "object",
  additionalProperties: false,
  properties: {
    task: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER, description: "The TaskCrew task number." },
    action: { type: "string", enum: ["cancel", "steer"], description: "Cancel a task or steer a running subagent." },
    message: { type: "string", description: "New instructions for a running subagent. Required only for steer." },
  },
  required: ["task", "action"],
} as const;

type ControlInput = { task: number; action: "cancel" } | { task: number; action: "steer"; message: string };

function parseControl(input: unknown): ControlInput {
  if (!isRecord(input) || Object.keys(input).some((key) => !Object.hasOwn(PARAMETERS.properties, key))) {
    throw new Error("Expected a task number, an action and a message only for steering.");
  }
  const { task, action, message } = input;
  if (!isTaskNumber(task)) throw new Error("Expected a positive TaskCrew task number.");
  if (action === "cancel") {
    if (Object.hasOwn(input, "message")) throw new Error("Omit the message when cancelling.");
    return { task, action };
  }
  if (action === "steer") {
    if (typeof message !== "string" || !message.trim()) throw new Error("Steering requires a nonblank message.");
    return { task, action, message };
  }
  throw new Error('Expected action "cancel" or "steer".');
}

export function registerTaskControl(pi: ExtensionAPI, lifecycle: TaskLifecycle, sessionSignal: AbortSignal): void {
  pi.registerTool<typeof PARAMETERS, undefined>({
    name: CONTROL_TOOL,
    label: "Task control",
    exposure: "model-only",
    description:
      "Control a TaskCrew task you launched directly on this session branch. " +
      "Cancel a queued or running task without waiting for cleanup, or send new instructions to a ready, running subagent without restarting it. " +
      "A steering receipt says whether Pi queued the message or an extension handled it, not whether the subagent acted on it.",
    parameters: PARAMETERS,
    prepareArguments(args) {
      // Pi coerces numeric strings and drops optional nulls before tool_call.
      return parseControl(args);
    },
    async execute(_id, args, caller, _update, ctx) {
      caller?.throwIfAborted();
      sessionSignal.throwIfAborted();
      if (process.env[RUN_MARKER_VARIABLE] !== undefined) {
        throw new Error("TaskCrew control is unavailable in restricted helpers.");
      }
      if (!pi.getActiveTools().includes(CONTROL_TOOL)) throw new Error("TaskCrew control is not active.");
      const input = parseControl(args);
      const { task } = input;
      let text: string;
      if (input.action === "steer") {
        const disposition = await lifecycle.steerOwned(task, ctx.sessionManager, input.message, caller);
        text =
          disposition === "queued"
            ? `Pi queued steering for task #${task} for a later model call after the current tools finish.`
            : `An extension handled steering for task #${task}.`;
      } else {
        const outcome = lifecycle.cancelOwned(task, ctx.sessionManager);
        if (!outcome) throw new Error(`Task #${task} is not available for control on this session branch.`);
        text =
          outcome === "requested"
            ? `Cancellation requested for task #${task}.`
            : outcome === "pending"
              ? `Cancellation already requested for task #${task}.`
              : `Task #${task} is no longer cancellable.`;
      }
      return { content: [{ type: "text", text }], details: undefined };
    },
  });
}
