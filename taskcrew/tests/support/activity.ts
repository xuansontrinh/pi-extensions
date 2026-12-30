import type { Theme } from "@earendil-works/pi-coding-agent";
import { KeybindingsManager, TUI_KEYBINDINGS, type KeybindingsConfig } from "@earendil-works/pi-tui";
import { vi } from "vitest";
import { createExecutionState } from "../../src/execution-state.js";
import { createInspector } from "../../src/inspector.js";
import type { TaskStatus, TaskView } from "../../src/renderer.js";
import type { Progress } from "../../src/types.js";
import type { Pi } from "./display.js";
import { KEYS, NOW, plain, taskView } from "./inspection.js";
import { boardRows, namingTheme } from "./layout.js";
import { parse } from "./parse-events.js";
import { jsonl, sessionHeader } from "./pi-events.js";
import { runOptions } from "./run-agent.js";
import { standInPi } from "./stand-in-pi.js";

export const ENTER = "\r";

/** Held runners wait for the test to signal that the child actually spawned. */
export function dispatchRuns(pi: Pi) {
  for (const { options, finished } of pi.runs) if (!finished) options.onStart?.();
}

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
  return {
    usage: state.usage(),
    tools: state.tools(),
    toolCount: state.toolCount(),
    output: state.partialText() ?? "",
  };
}

async function runnerReports(records: unknown[]): Promise<Progress[]> {
  const { runAgent } = await vi.importActual<typeof import("../../src/runner.js")>("../../src/runner.js");
  const reported: Progress[] = [];
  const standIn = await standInPi([{ stdout: jsonl(sessionHeader, ...records) }]);
  await runAgent(runOptions(standIn, { onProgress: (progress) => reported.push(progress) }));
  return reported;
}

/** The same from the runner itself, also in a file that mocks it, for what the state alone does not tell. */
export const reportedProgress = async (...records: unknown[]) => (await runnerReports(records)).at(-1)!;

/** What the runner reports before the child is gone, after which it leaves out the unfinished calls. */
export const progressWhileRunning = async (...records: unknown[]) => (await runnerReports(records)).at(-2)!;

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

interface SurfaceSize {
  width: number;
  rows?: number;
}

/** Both places that list the tasks, as rows for `taskBlocks`. */
export const taskSurfaces = {
  board: (views: TaskView[], { width, rows = 30 }: SurfaceSize) => boardRows(views, { width, rows, mode: "full" }),
  list: (views: TaskView[], { width, rows = 30 }: SurfaceSize) =>
    inspectTasks(views, { width, height: rows })
      .press("l")
      .split("\n")
      .map((row) => row.trimEnd()),
};

const TITLES = ["Broken links", "Token expiry", "Stale entries"];

export interface ListOptions {
  width?: number;
  /** Without them, the list gets no keybinding manager. */
  bindings?: KeybindingsConfig;
}

/** Lists three tasks in the naming theme. The first one has completed, and the others are running. */
export function openTaskList(currentRun: string[], { width = 100, bindings }: ListOptions = {}) {
  const inspector = createInspector({
    now: () => NOW,
    height: 24,
    onClose: () => undefined,
    currentRun: () => currentRun,
    theme: namingTheme,
    ...(bindings && { keybindings: new KeybindingsManager(TUI_KEYBINDINGS, bindings) }),
  });
  const update = (id: string, status: TaskStatus) =>
    inspector.update(taskView({ id, title: TITLES[Number(id) - 1] ?? "New task", status }));
  TITLES.forEach((_title, index) => update(`${index + 1}`, index === 0 ? "completed" : "running"));
  inspector.openList();
  const written = (...keys: string[]) => {
    keys.forEach((key) => inspector.handleInput(key));
    return inspector.render(width).join("\n");
  };
  return { update, written, press: (...keys: string[]) => plain([written(...keys)]) };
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
