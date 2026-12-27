import type { Theme } from "@earendil-works/pi-coding-agent";
import {
  replaceControlCharacters,
  stripTerminalSequences,
  truncateToWidth,
  TuiMainScreen,
  visibleWidth,
  type Component,
  type TUI,
} from "@earendil-works/pi-tui";
import type { ThinkingLevel, ToolActivity, Usage } from "./types.js";
import { FINAL_STATUSES, finalizedCall, type CallResult, type VerifiedReply } from "./verification.js";

export {
  describeCall,
  digestOf,
  failureHeading,
  outcomesOf,
  TOO_LONG,
  unchangedDetails,
  type CallDetails,
} from "./verification.js";

export type TaskStatus = "queued" | "running" | "completed" | "failed" | "cancelled";

export interface TaskView {
  /** The number of the task in its session. */
  id: string;
  agent: string;
  title?: string;
  task: string;
  status: TaskStatus;
  model?: string;
  /** The requested level, which Pi adapts to what the model supports. */
  thinkingLevel?: ThinkingLevel;
  reportedThinkingLevel?: ThinkingLevel;
  startedAt?: number;
  endedAt?: number;
  usage: Usage;
  tools: ToolActivity[];
  output: string;
  error?: string;
}

/** What is saved of a finished task, without its progress. Sessions saved by older versions have no numbers. */
export type TaskResult = Omit<TaskView, "id" | "tools"> & { number?: number };

const ICONS: Record<TaskStatus, string> = { queued: "○", running: "▶", completed: "✓", failed: "✗", cancelled: "⊘" };
const TOOL_MARKS: Record<ToolActivity["state"], string> = { running: "…", done: "✓", failed: "✗" };
const PREVIEW_LINES = 2;
const MAX_LIVE_ROWS = 10;
/** A longer agent name gives way to the rest of a live row, but not entirely. */
const MIN_AGENT_WIDTH = 4;
/** Which tasks the live area keeps when it has no room for all of them. */
const LIVE_PRIORITY: TaskStatus[] = ["running", "queued", "completed", "failed", "cancelled"];
const INSPECT_HINT = "/subagents to inspect the tasks";

/** Models write most of what is shown, and a control sequence in it could redraw the parent's terminal. */
export const printable = (line: string) =>
  replaceControlCharacters(stripTerminalSequences(line).replaceAll("\t", "   "));

export const toolLabel = ({ name, state }: ToolActivity) => `${name} ${TOOL_MARKS[state]}`;

const oneLine = (text: string, max: number) => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

function formatDuration(ms: number): string {
  const seconds = Math.floor(Math.max(0, ms) / 1000);
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

const tokens = (count: number) => (count < 1000 ? String(count) : `${(count / 1000).toFixed(1)}k`);

function formatUsage({ input, output, cacheRead, cacheWrite, cost }: Usage): string {
  return [
    (input || output) && `↑${tokens(input)} ↓${tokens(output)}`,
    cacheRead && `cache read ${tokens(cacheRead)}`,
    cacheWrite && `cache write ${tokens(cacheWrite)}`,
    cost && `$${cost.toFixed(4)}`,
  ]
    .filter(Boolean)
    .join(" ");
}

export function metaLine(view: TaskResult, now: number): string {
  const thinkingLevel = view.reportedThinkingLevel ?? view.thinkingLevel;
  return [
    view.startedAt !== undefined && formatDuration((view.endedAt ?? now) - view.startedAt),
    formatUsage(view.usage),
    thinkingLevel && `thinking ${thinkingLevel}`,
    // Last, because a long identifier would push the rest off a line cut to the terminal's width.
    view.model,
  ]
    .filter(Boolean)
    .join(" · ");
}

const titlePart = (title: unknown) => (title ? ` — ${oneLine(String(title), 80)}` : "");
const numberPart = (number: string | number | undefined) => (number === undefined ? "" : ` #${number}`);

function taskLabel({ agent, title, status }: TaskResult, { activity = "", width = Infinity } = {}): string {
  const icon = ICONS[status];
  const rest = printable(` ${status}${activity}${titlePart(title)}`);
  const agentWidth = Math.max(MIN_AGENT_WIDTH, width - visibleWidth(`${icon} ${rest}`));
  return `${icon} ${truncateToWidth(printable(agent), agentWidth, "…")}${rest}`;
}

const statusLine = (view: TaskResult, now: number, room?: Parameters<typeof taskLabel>[1]) =>
  printable([taskLabel(view, room), metaLine(view, now)].filter(Boolean).join(" · "));

/** Many running tools must not push the task off a narrow row. */
const maxActivity = (width: number) => Math.min(30, Math.floor(width / 4));

export function renderProgress(
  views: readonly TaskView[],
  { now, width = Infinity, numbered = [] }: { now: number; width?: number; numbered?: readonly TaskView[] },
): string[] {
  return views.map((view) => {
    const tools = view.tools.flatMap(({ name, state }) => (state === "running" ? [name] : []));
    const number = !view.title || numbered.includes(view) ? numberPart(view.id) : "";
    const activity =
      view.status === "running" && tools.length > 0 ? ` (${oneLine(tools.join(", "), maxActivity(width))})` : "";
    return statusLine(view, now, { activity: number + activity, width });
  });
}

/**
 * The tasks whose rows can look the same once cut to the width. Judged by the least room that a task can get, and among
 * all tasks, so that a task does not gain or lose its number as tools and rows come and go.
 */
function lookalikes(views: readonly TaskView[], width: number): TaskView[] {
  const activity = ` (${"x".repeat(maxActivity(width))})`;
  const visibleLabel = (view: TaskView, room: number) => {
    const label = truncateToWidth(taskLabel({ ...view, status: "running" }, { activity, width: room }), width, "");
    // Only a label that was cut ends in a reset sequence, which nobody can see, and maybe in a blank.
    return stripTerminalSequences(label).trimEnd();
  };
  const labels = views.map((view) => visibleLabel(view, width));
  // How much of an agent's name fits depends on the task, but does not tell which task of that agent a row shows.
  const tasksOfAgent = views.map((view) => `${view.agent}\n${visibleLabel(view, 0)}`);
  return views.filter((_view, index) =>
    [labels, tasksOfAgent].some((keys) => keys.indexOf(keys[index]!) !== keys.lastIndexOf(keys[index]!)),
  );
}

function renderText(text: string, expanded: boolean): string[] {
  if (expanded) return text.trimEnd().split("\n").map(printable);
  const lines = text.trim().split(/\n\s*/);
  const hidden = lines.length - PREVIEW_LINES;
  return [
    ...lines.slice(0, PREVIEW_LINES).map((line) => `  ${printable(oneLine(line, 120))}`),
    ...(hidden > 0 ? [`  … ${hidden} more lines`] : []),
  ];
}

const COMPLETENESS_LABELS: Record<VerifiedReply["completeness"], string> = {
  complete: "Reply of a task",
  partial: "Partial reply of a task",
  unknown: "Reply of a task (completeness unknown)",
};

const renderReply = (
  { output, error }: Pick<TaskResult, "output" | "error">,
  expanded: boolean,
  outputLabel: string[] = [],
) => [
  ...(error ? renderText(`Error: ${error}`, expanded) : []),
  ...(output ? [...outputLabel, ...renderText(output, expanded)] : []),
];

export function renderResult(views: readonly TaskResult[], { expanded = false, marksPartial = false } = {}): string[] {
  const now = Date.now();
  return views.flatMap((view, index) => {
    const line = statusLine(view, now, { activity: view.title ? "" : numberPart(view.number) });
    return [
      ...(expanded && index > 0 ? [""] : []),
      expanded ? line : oneLine(line, 200),
      ...renderReply(view, expanded, marksPartial && view.status !== "completed" ? [COMPLETENESS_LABELS.partial] : []),
    ];
  });
}

export interface CallLabel {
  numbers?: readonly (number | undefined)[];
  /** How many of the tasks are shown, unless all are. */
  shown?: number;
}

/** The label of a call. Its arguments can still be streaming, or be ones that the tool will reject. */
export function renderCall(
  args: Record<string, unknown>,
  { expanded, numbers = [], shown }: CallLabel & { expanded: boolean },
): string[] {
  const requests: unknown[] = Array.isArray(args.tasks) ? args.tasks : [args];
  const lines = requests.slice(0, shown).flatMap((request, index) => {
    const { agent = "…", title, task = "…", model, thinkingLevel } = (request ?? {}) as Record<string, unknown>;
    const label = `subagent ${agent}${titlePart(title) || numberPart(numbers[index])}`;
    if (!expanded) return [label];
    const settings = [model, thinkingLevel && `thinking ${thinkingLevel}`].filter(Boolean).map((text) => ` · ${text}`);
    return [
      `${label}${settings.join("")}`,
      ...String(task)
        .split("\n")
        .map((line) => `  ${line}`),
    ];
  });
  return lines.map(printable);
}

export function renderCallResult(result: CallResult, { expanded }: { expanded: boolean }): string[] {
  const { tasks, text } = finalizedCall(result);
  return [
    ...(text ? [`${result.isError ? `${ICONS.failed} ` : ""}Result of the call`, ...renderText(text, expanded)] : []),
    // Tasks have replies next to a text of the whole call only if these were too long to return.
    ...renderResult(tasks, { expanded, marksPartial: text !== undefined }),
  ];
}

export function renderGroup(results: readonly CallResult[], { expanded }: { expanded: boolean }): string[] {
  const statuses = results.flatMap(({ details }): TaskStatus[] =>
    details?.mode === "none" ? ["failed"] : (details?.tasks ?? []).map(({ status }) => status),
  );
  const counts = FINAL_STATUSES.flatMap((outcome) => {
    const count = statuses.filter((status) => status === outcome).length;
    return count > 0 ? [`${count} ${outcome}`] : [];
  });
  const unverified = results.filter(({ details }) => !details).length;
  if (unverified > 0) counts.push(`${unverified} ${unverified === 1 ? "call" : "calls"} without statuses`);
  return [
    `Subagents: ${counts.join(" · ")}`,
    ...results.flatMap((result) => [
      ...(expanded ? [""] : []),
      ...(result.details
        ? renderCallResult(result, { expanded })
        : [
            "Result of the call (individual task statuses are unavailable)",
            ...renderText(finalizedCall(result).text ?? "", expanded),
            ...(result.replies ?? []).flatMap((reply) => [
              reply.output ? COMPLETENESS_LABELS[reply.completeness] : "Error of a task",
              ...renderReply(reply, expanded),
            ]),
          ]),
    ]),
  ];
}

export function renderLive(
  views: readonly TaskView[],
  { now, rows, width = Infinity }: { now: number; rows: number; width?: number },
): string[] {
  const options = { now, width, numbered: lookalikes(views, width) };
  if (views.length <= rows) return [...renderProgress(views, options), INSPECT_HINT].slice(0, rows);
  const kept = views
    .toSorted((a, b) => LIVE_PRIORITY.indexOf(a.status) - LIVE_PRIORITY.indexOf(b.status))
    .slice(0, Math.max(0, rows - 1));
  const shown = views.filter((view) => kept.includes(view));
  const more = `+${views.length - shown.length} more · ${INSPECT_HINT}`;
  return [...renderProgress(shown, options), more].slice(0, rows);
}

export function refreshElapsedTimes(tui: TUI): () => void {
  const clock = setInterval(() => tui.requestRender(), 1000);
  clock.unref();
  return () => clearInterval(clock);
}

export function createLiveArea(tui: TUI, theme: Theme, tasks: () => TaskView[]): Component & { dispose(): void } {
  /** Stands for the live area while the rows around it are measured. */
  const PLACE = "\0";
  let measuring = false;
  let lastStart = 0;

  /**
   * In regular mode Pi clears the terminal's scrollback when a row above the screen changes. New results follow the last
   * row of the conversation, so that row stays on screen, however tall the editor below it gets. A popup of the editor
   * can still push the top of the live area off a small screen. What is there then has to stay as it is.
   */
  function measure(width: number): { rows: number; scrolledOff: string[] } {
    const [conversation, ...below] = tui.children;
    measuring = true;
    const around = below.flatMap((component) => component.render(width));
    measuring = false;
    const rows = Math.max(0, Math.min(MAX_LIVE_ROWS, tui.terminal.rows - around.length));
    if (!conversation || !(tui instanceof TuiMainScreen)) return { rows, scrolledOff: [] };

    const start = conversation.render(width).length + around.indexOf(PLACE);
    const { previousLines, previousViewportTop, previousWidth, previousHeight } = tui.captureRenderState();
    // Pi draws everything again, and from another row, once the terminal's size or the rows above have changed.
    const redraws = start !== lastStart || width !== previousWidth || tui.terminal.rows !== previousHeight;
    lastStart = start;
    return { rows, scrolledOff: redraws ? [] : previousLines.slice(start, previousViewportTop) };
  }

  return {
    render(width) {
      if (measuring) return [PLACE];
      if (tasks().length === 0) return [];
      const { rows, scrolledOff } = measure(width);
      if (rows === 0) return [];
      const lines = renderLive(tasks(), { now: Date.now(), rows, width });
      // Without an ellipsis, which would hide the end of a task that just fits.
      return [...scrolledOff, ...lines.map((line) => theme.fg("muted", truncateToWidth(line, width, "")))];
    },
    invalidate() {},
    dispose: refreshElapsedTimes(tui),
  };
}
