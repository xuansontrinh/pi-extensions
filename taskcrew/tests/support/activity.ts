import type { Theme } from "@earendil-works/pi-coding-agent";
import { vi } from "vitest";
import { createExecutionState } from "../../src/execution-state.js";
import { createInspector } from "../../src/inspector.js";
import type { TaskView } from "../../src/renderer.js";
import type { Progress } from "../../src/types.js";
import type { Pi } from "./display.js";
import { KEYS, NOW, plain } from "./inspection.js";
import { parse } from "./parse-events.js";
import { jsonl } from "./pi-events.js";
import { runOptions } from "./run-agent.js";
import { standInPi } from "./stand-in-pi.js";

export const ENTER = "\r";

export const toolStart = (toolCallId: string, toolName: string, args: unknown = {}) => ({
  type: "tool_execution_start",
  toolCallId,
  toolName,
  args,
});

export const toolEnd = (toolCallId: string, toolName: string, text = "", isError = false) => ({
  type: "tool_execution_end",
  toolCallId,
  toolName,
  result: { content: [{ type: "text", text }] },
  isError,
});

/** What the runner reports once the child has emitted these records. */
export function progressOf(...records: unknown[]): Progress {
  const state = createExecutionState();
  state.apply(parse(...records));
  return { usage: state.usage(), tools: state.tools(), output: state.partialText() ?? "" };
}

/** The same from the runner itself, also in a file that mocks it, for what the state alone does not tell. */
export async function reportedProgress(...records: unknown[]): Promise<Progress> {
  const { runAgent } = await vi.importActual<typeof import("../../src/runner.js")>("../../src/runner.js");
  const reported: Progress[] = [];
  const standIn = await standInPi([{ stdout: jsonl(...records) }]);
  await runAgent(runOptions(standIn, { onProgress: (progress) => reported.push(progress) }));
  return reported.at(-1)!;
}

interface InspectOptions {
  height?: number;
  width?: number;
  theme?: Theme;
}

/** Inspects the first of the views, which is the oldest task. */
export function inspectTasks(views: TaskView[], { height = 40, width = 100, theme }: InspectOptions = {}) {
  const onClose = vi.fn();
  const inspector = createInspector({ now: () => NOW, height, onClose, ...(theme && { theme }) });
  views.forEach((view) => inspector.update(view));
  inspector.select(views[0]!.id);
  const screen = () => plain(inspector.render(width));
  return {
    inspector,
    onClose,
    screen,
    press(...keys: string[]) {
      for (const key of keys) {
        inspector.handleInput(key);
        inspector.render(width);
      }
      return screen();
    },
  };
}

/** From the list, where /taskcrew opens if there are several tasks. The first task comes after all newer ones. */
export const TO_FIRST_TASK = [ENTER, ...Array<string>(10).fill(KEYS.right)];

/** Runs /taskcrew, goes on to the first task, and returns what leads back to the parent. */
export async function inspectFirstTask(pi: Pi) {
  const opensList = pi.runs.length > 1;
  async function press(keys: string[]) {
    for (const key of keys) pi.press(key);
    await pi.settle();
  }
  pi.command("/taskcrew");
  await pi.settle();
  if (opensList) await press(TO_FIRST_TASK);
  return () => press(opensList ? [KEYS.escape, KEYS.escape] : [KEYS.escape]);
}

/** A theme that leaves the text as it is. */
export const plainTheme = new Proxy(
  {},
  { get: () => (first: string, second?: unknown) => (typeof second === "string" ? second : first) },
);
