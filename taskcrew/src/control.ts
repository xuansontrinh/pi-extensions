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
    action: { type: "string", enum: ["cancel"], description: "Request cancellation of one task." },
  },
  required: ["task", "action"],
} as const;

function parseCancellation(input: unknown) {
  if (
    !isRecord(input) ||
    input.action !== "cancel" ||
    Object.keys(input).some((key) => !Object.hasOwn(PARAMETERS.properties, key))
  ) {
    throw new Error('Expected a task number and action "cancel", without a message.');
  }
  const { task } = input;
  if (!isTaskNumber(task)) {
    throw new Error("Expected a positive TaskCrew task number.");
  }
  return { task, action: input.action };
}

export function registerTaskControl(pi: ExtensionAPI, lifecycle: TaskLifecycle, sessionSignal: AbortSignal): void {
  pi.registerTool<typeof PARAMETERS, undefined>({
    name: CONTROL_TOOL,
    label: "Task control",
    exposure: "model-only",
    description:
      "Request cancellation of a queued or running TaskCrew task you launched directly on this session branch. " +
      "The request does not wait for cleanup or replace the task's final result.",
    parameters: PARAMETERS,
    prepareArguments(args) {
      // Pi coerces numeric strings and drops optional nulls before tool_call.
      return parseCancellation(args);
    },
    async execute(_id, args, caller, _update, ctx) {
      caller?.throwIfAborted();
      sessionSignal.throwIfAborted();
      if (process.env[RUN_MARKER_VARIABLE] !== undefined) {
        throw new Error("TaskCrew control is unavailable in restricted helpers.");
      }
      if (!pi.getActiveTools().includes(CONTROL_TOOL)) throw new Error("TaskCrew control is not active.");
      const { task } = parseCancellation(args);
      const outcome = lifecycle.cancelOwned(task, ctx.sessionManager);
      if (!outcome) throw new Error(`Task #${task} is not available for control on this session branch.`);
      const text =
        outcome === "requested"
          ? `Cancellation requested for task #${task}.`
          : outcome === "pending"
            ? `Cancellation already requested for task #${task}.`
            : `Task #${task} is no longer cancellable.`;
      return { content: [{ type: "text", text }], details: undefined };
    },
  });
}
