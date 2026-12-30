import { homedir } from "node:os";
import { sep } from "node:path";
import { getMarkdownTheme, type MessageRenderer, type Theme, type ThemeColor } from "@earendil-works/pi-coding-agent";
import {
  Box,
  Markdown,
  replaceControlCharacters,
  Spacer,
  stripTerminalSequences,
  Text,
  truncateToWidth,
  TuiMainScreen,
  visibleWidth,
  type Component,
  type TUI,
} from "@earendil-works/pi-tui";
import type { CompletionRecord, GroupResult } from "./transcript.js";
import type { BackgroundShortcut, BoardSettings, LastTool, ThinkingLevel, ToolActivity, Usage } from "./types.js";
import {
  backgroundReceiptOf,
  commandResultOf,
  FINAL_STATUSES,
  finalizedCall,
  listIn,
  tryRead,
  valueIn,
  type BackgroundReceipt,
  type CallResult,
  type Dispatch,
  type VerifiedReply,
} from "./verification.js";

export {
  describeCall,
  digestOf,
  failureHeading,
  outcomesOf,
  TOO_LONG,
  unchangedDetails,
  type CallDetails,
} from "./verification.js";

/** While a crew member runs and in the inspector, only the end of a long reply is kept. */
export const MAX_VIEW_CHARS = 50_000;

/** `unknown` is only for a task that is restored from the parent's session without its outcome. */
export type TaskStatus = "queued" | "running" | "completed" | "failed" | "cancelled" | "unknown";

export interface TaskView {
  /** The number of the task in its session. */
  id: string;
  kind?: "agent" | "shell";
  mode?: "foreground" | "background";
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
  toolCount?: number;
  lastTool?: LastTool;
  output: string;
  commandOutput?: import("./command-output.js").CommandOutputInfo | "unverified";
  cwd?: string;
  timeoutMs?: number;
  /** Only known once a crew member has a slot, even if it is still waiting for the extension cache. */
  dispatched?: boolean;
  error?: string;
  /** The file in which the child saves its session, and since when, if it does. */
  history?: { file: string; startedAt: number };
  /** Set if the view comes from the parent's session, which does not tell the tool calls. */
  isRestored?: true;
}

/** What is saved of a finished task, without its progress. Sessions saved by older versions have no numbers. */
export type TaskResult = Omit<
  TaskView,
  | "id"
  | "kind"
  | "mode"
  | "tools"
  | "toolCount"
  | "lastTool"
  | "history"
  | "isRestored"
  | "commandOutput"
  | "cwd"
  | "timeoutMs"
  | "dispatched"
> & {
  number?: number;
};

export type Colors = Pick<Theme, "fg" | "bg" | "bold">;
export const NO_COLORS: Colors = { fg: (_color, text) => text, bg: (_color, text) => text, bold: (text) => text };

export const ICONS: Record<TaskStatus, string> = {
  queued: "○",
  running: "▶",
  completed: "✓",
  failed: "✗",
  cancelled: "⊘",
  unknown: "?",
};
const STATUS_COLORS: Record<TaskStatus, ThemeColor> = {
  queued: "warning",
  running: "accent",
  completed: "success",
  failed: "error",
  cancelled: "muted",
  unknown: "warning",
};
const TOOL_MARKS: Record<ToolActivity["state"], string> = { running: "▶", done: "✓", failed: "✗", unfinished: "⊘" };
const TOOL_COLORS: Record<ToolActivity["state"], ThemeColor> = {
  running: "accent",
  done: "success",
  failed: "error",
  unfinished: "muted",
};
const PREVIEW_LINES = 2;
const PREVIEW_CHARS = 120;
/** What a tool call does is not cut shorter than this to show its time. */
const MIN_ACTION_WIDTH = 8;
/** Fits "▶ Run tests". A short row leaves the calls out rather than cut a longer activity to less than this. */
const MIN_ACTIVITY_WIDTH = 11;
/** With room for this many tasks, the live area leaves some out rather than the lines between its parts. */
const MIN_ROWS_FOR_RULES = 8;
/** Which tasks the live area keeps when it has no room for all of them. */
const LIVE_PRIORITY: TaskStatus[] = ["running", "failed", "queued", "completed", "cancelled"];
const COMMAND = "/taskcrew";
/** Fits the longest status and its symbol. */
const STATUS_WIDTH = 12;

/** Models write most of what is shown, and a control sequence in it could redraw the parent's terminal. */
export const printable = (line: string) =>
  replaceControlCharacters(stripTerminalSequences(line).replaceAll("\t", "   "));

export function completionText(text: string): string {
  // Pi's display helper recognizes the sequences it emits, not every CSI or 8-bit terminal sequence.
  const sequences =
    /(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]|(?:\x1b[\]PX^_]|[\x90\x98\x9d-\x9f])[\s\S]*?(?:\x07|\x1b\\|\x9c)/g;
  return text
    .replace(sequences, "")
    .replaceAll("\r\n", "\n")
    .replaceAll("\t", " ")
    .split("\n")
    .map(printable)
    .join("\n");
}

export function resultText(draw: (width: number) => string[], padding = 0): Component {
  const text = new Text("", padding, 0);
  let previousWidth: number | undefined;
  return {
    render(width) {
      if (width !== previousWidth) {
        text.setText(draw(width - padding * 2).join("\n"));
        previousWidth = width;
      }
      return text.render(width);
    },
    invalidate() {
      previousWidth = undefined;
    },
  };
}

export function renderCompletion(
  { customType, content }: Parameters<MessageRenderer>[0],
  { expanded, outputPad, keyText }: Parameters<MessageRenderer>[1],
  theme: Theme,
  record?: CompletionRecord,
): Component {
  const rows = record && Array.isArray(content) ? completionRows(content, record, expanded, theme) : undefined;
  if (record && rows) {
    const statuses = record.statuses.map(({ status }) => status);
    const shortcut = keyText("app.tools.expand");
    return resultText(
      (width) => [
        ...resultHeading("Background results", statuses, { expanded, theme, width, shortcut }),
        "",
        ...rows.flatMap((row, index) => [...(expanded && index > 0 ? [""] : []), ...outcomeRows(row, width, theme)]),
      ],
      outputPad,
    );
  }
  const text =
    typeof content === "string"
      ? content
      : content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
  const box = new Box(outputPad, 1, (line) => theme.bg("customMessageBg", line));
  box.addChild(new Text(theme.fg("customMessageLabel", theme.bold(`[${customType}]`)), 0, 0));
  box.addChild(new Spacer(1));
  box.addChild(
    new Markdown(text.split("\n").map(printable).join("\n"), 0, 0, getMarkdownTheme(), {
      color: (line) => theme.fg("customMessageText", line),
    }),
  );
  return box;
}

function completionRows(
  content: Exclude<Parameters<MessageRenderer>[0]["content"], string>,
  record: CompletionRecord,
  expanded: boolean,
  theme: Colors,
) {
  if (!Array.isArray(record.rows) || record.rows.length !== record.statuses.length) return;
  const rows = [];
  for (const [position, row] of record.rows.entries()) {
    if (!row || typeof row.name !== "string" || !Number.isSafeInteger(row.block)) return;
    const block = content[row.block];
    if (block?.type !== "text") return;
    const { kind, number, status } = record.statuses[position]!;
    let body = block.text.trim();
    if (kind === "shell") {
      rows.push(commandOutcome(row.name, number, status, body, expanded, theme));
      continue;
    }
    if (row.index !== undefined) {
      const batch = tryRead((): unknown => JSON.parse(body));
      const item = Array.isArray(batch) ? batch[row.index] : undefined;
      const text = valueIn(item, status === "completed" ? "output" : "error");
      if (typeof text !== "string") return;
      body = text;
    }
    const title = typeof row.title === "string" ? row.title : undefined;
    const label = outcomeLine({ kind, number, status, agent: row.name, task: row.name, title }, theme);
    const meta = typeof row.metrics === "string" ? row.metrics : "";
    rows.push({ label, meta, reply: body ? renderText(body, expanded) : [] });
  }
  return rows;
}

const oneLine = (text: string, max: number) => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

/** Without the escape sequences that Pi adds to a text it cuts, because they would end the background of a row. */
export const cutText = (text: string, width: number) => stripTerminalSequences(truncateToWidth(text, width, "…"));
export const padText = (text: string, width: number) => text + " ".repeat(Math.max(0, width - visibleWidth(text)));

export function shortPath(path: string): string {
  const home = homedir();
  return path === home || path.startsWith(home + sep) ? `~${path.slice(home.length)}` : path;
}

export const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

const KEY_NAMES: Record<string, string> = {
  up: "↑",
  down: "↓",
  left: "←",
  right: "→",
  escape: "Esc",
  return: "Enter",
  pageup: "PgUp",
  pagedown: "PgDn",
};

/** A letter stays lowercase unless it has a modifier, because an uppercase one would need Shift. */
export const nameKey = (key: string) =>
  key
    .split(/\+(?=.)/)
    .map((part) => KEY_NAMES[part.toLowerCase()] ?? (key.length === 1 ? part : capitalize(part)))
    .join("+");

export const brand = (theme: Colors) => theme.fg("accent", theme.bold("TASKCREW"));
export const rule = (width: number, theme: Colors) => theme.fg("borderMuted", "─".repeat(width));

/** The left and the right part at both ends of a line, unless they do not fit next to each other. */
export function spread(left: string, right: string, width: number, minGap = 2): string | undefined {
  const gap = width - visibleWidth(left) - visibleWidth(right);
  return gap >= minGap ? left + " ".repeat(gap) + right : undefined;
}

const statusText = (status: TaskStatus) => `${ICONS[status]} ${capitalize(status)}`;
type StatusView = Pick<TaskView, "status" | "kind" | "dispatched">;
export const waitingForSlot = ({ status, kind, dispatched }: StatusView) =>
  status === "queued" && kind !== "shell" && dispatched === undefined;

export function drawStatus(view: StatusView, theme: Colors, width?: number) {
  const { status, dispatched } = view;
  const preparing = (status === "running" && dispatched === false) || (status === "queued" && !waitingForSlot(view));
  const label = preparing ? "○ Preparing" : statusText(status);
  const shown = width === undefined ? label : padText(width >= STATUS_WIDTH ? label : label.slice(0, 1), width);
  return theme.fg(STATUS_COLORS[status], shown);
}

const actionOf = ({ label, name }: LastTool) => oneLine(printable(label ?? name), 200);

/** As the parent observed it, or else as Pi measured it. The end of a finished call can be unknown. */
function callTime(tool: ToolActivity, now: number): string {
  const { state, endedAt, durationMs } = tool;
  const observed = state === "running" || endedAt !== undefined ? elapsedTime(tool, now) : "";
  return observed || (durationMs === undefined ? "" : formatDuration(durationMs));
}

export function toolLine(tool: ToolActivity, width: number, theme: Colors, now: number): string {
  const mark = theme.fg(TOOL_COLORS[tool.state], TOOL_MARKS[tool.state]);
  const time = callTime(tool, now);
  const room = width - 3 - time.length;
  if (!time || room < MIN_ACTION_WIDTH) return `${mark} ${cutText(actionOf(tool), width - 2)}`;
  return `${mark} ${padText(cutText(actionOf(tool), room), room)} ${theme.fg("muted", time)}`;
}

export const countCalls = ({ tools, toolCount = tools.length }: Pick<TaskView, "tools" | "toolCount">) => toolCount;
export const callsText = (count: number) => `${count} ${count === 1 ? "call" : "calls"}`;

function formatDuration(ms: number): string {
  const seconds = Math.floor(Math.max(0, ms) / 1000);
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

export function formatTimeout(ms: number): string {
  if (ms % 60_000 === 0) return `${ms / 60_000}m`;
  return ms % 1000 === 0 ? formatDuration(ms) : `${ms / 1000}s`;
}

export const elapsedTime = ({ startedAt, endedAt }: Pick<TaskView, "startedAt" | "endedAt">, now: number) =>
  startedAt === undefined ? "" : formatDuration((endedAt ?? now) - startedAt);

const tokens = (count: number) => (count < 1000 ? String(count) : `${(count / 1000).toFixed(1)}k`);

const tokenUsage = ({ input, output }: Usage) => (input || output) && `↑${tokens(input)} ↓${tokens(output)}`;
const cacheUsage = ({ cacheRead, cacheWrite }: Usage) =>
  [cacheRead && `cache read ${tokens(cacheRead)}`, cacheWrite && `cache write ${tokens(cacheWrite)}`]
    .filter(Boolean)
    .join(" ");
const costOf = ({ cost }: Usage) => cost && `$${cost.toFixed(4)}`;

export function formatUsage(usage: Usage): string {
  return [tokenUsage(usage), cacheUsage(usage), costOf(usage)].filter(Boolean).join(" ");
}

export function crewMetrics({ startedAt, endedAt, usage }: TaskResult): string {
  const elapsed = startedAt !== undefined && endedAt !== undefined && formatDuration(endedAt - startedAt);
  return [elapsed, tokenUsage(usage), costOf(usage)].filter(Boolean).join(" · ");
}

export const formatThinkingLevel = ({ thinkingLevel, reportedThinkingLevel = thinkingLevel }: TaskResult) =>
  reportedThinkingLevel && `thinking ${reportedThinkingLevel}`;

function metaLine(view: TaskResult, now: number, calls = ""): string {
  return [
    elapsedTime(view, now),
    calls,
    formatUsage(view.usage),
    formatThinkingLevel(view),
    // Last, because a long identifier would push the rest off a line cut to the terminal's width.
    view.model,
  ]
    .filter(Boolean)
    .join(" · ");
}

const titlePart = (title: string | undefined) => (title ? ` — ${oneLine(title, 80)}` : "");
const numberPart = (number: string | number | undefined) => (number === undefined ? "" : ` #${number}`);

const runningTools = ({ tools }: TaskView) =>
  tools.flatMap((tool) => (tool.state === "running" ? [actionOf(tool)] : [])).join(", ");

function callsOf(view: TaskView): string {
  const isUncounted = view.isRestored && view.toolCount === undefined;
  return view.kind === "shell" || view.status === "queued" || isUncounted ? "" : callsText(countCalls(view));
}

export function renderProgress(views: readonly TaskView[], { now }: { now: number }): string[] {
  return views.map((view) => {
    const tools = view.status === "running" ? runningTools(view) : "";
    const label = [
      `${ICONS[view.status]} ${printable(view.agent)} ${view.status}`,
      view.title ? "" : numberPart(view.id),
      tools && ` (${oneLine(tools, 30)})`,
      titlePart(printable(view.title ?? "")),
    ].join("");
    return printable([label, metaLine(view, now, callsOf(view))].filter(Boolean).join(" · "));
  });
}

/** What a running task does, or did last. A retry can drop calls that never ended, which leaves neither. */
function currentTool(view: TaskView): { state: ToolActivity["state"]; action: string } | undefined {
  const { status, lastTool } = view;
  if (status !== "running") return undefined;
  const running = runningTools(view);
  if (running) return { state: "running", action: running };
  return lastTool && { state: lastTool.state, action: actionOf(lastTool) };
}

/** What is known of the work on a task. One that was cancelled normally has no error, so no reason. */
function activityOf(view: TaskView): string {
  if (view.kind === "shell") {
    if (view.status === "running") return oneLine(printable(view.output.trimEnd().split("\n").at(-1) ?? ""), 200);
    if (view.status === "queued") return "Preparing command";
  }
  const tool = currentTool(view);
  if (tool) return `${TOOL_MARKS[tool.state]} ${tool.action}`;
  if (view.status === "running") return countCalls(view) === 0 ? "Waiting for first activity" : "";
  if (view.status === "queued") return waitingForSlot(view) ? "Waiting for a slot" : "Preparing crew member";
  if (view.status === "completed") return "Finished";
  if (view.status === "unknown") return "Outcome not recorded";
  return oneLine(printable(view.error ?? ""), 200);
}

export const commandText = (command: string) => completionText(command.replaceAll("\t", "⇥"));
const commandPreview = (command: string) => commandText(command).replaceAll("\n", " ↵ ");

export const taskName = ({ kind, agent, task }: Pick<TaskView, "kind" | "agent" | "task">) =>
  kind === "shell" ? commandPreview(task) : oneLine(printable(agent), 200);

export const taskKind = ({ kind }: Pick<TaskView, "kind">) => (kind === "shell" ? "Command" : "Crew");

export const drawTaskName = (view: Pick<TaskView, "kind" | "agent" | "task">, theme: Colors, width = 200) => {
  const kind = taskKind(view);
  return (
    theme.fg("muted", `${kind} `) + theme.fg("accent", theme.bold(cutText(taskName(view), width - kind.length - 1)))
  );
};

export const commandTitle = "Run command";

type Field = "status" | "title" | "activity" | "calls" | "time";
/** The fields in each row of a task, with their widths. */
export type TaskColumns = [field: Field, width: number][][];

/**
 * At narrow widths, activity can use a second row without squeezing the task identity.
 */
export function fitColumns(
  views: readonly TaskView[],
  { width, now, isShort }: { width: number; now: number; isShort: boolean },
): TaskColumns {
  const widest = (texts: string[]) => Math.max(0, ...texts.map(visibleWidth));
  const calls = widest(views.map(callsOf));
  const time = widest(views.map((view) => elapsedTime(view, now)));

  const bg = views.some(({ mode }) => mode === "background") ? 3 : 0;
  const status = (width >= 32 ? STATUS_WIDTH : 1) + bg;
  const narrowTime = time && Math.max(7, time);
  const left = width - status - 1 - (narrowTime && narrowTime + 1);
  const room = left - (calls && calls + 1);
  if (room >= 48) {
    const activity = Math.max(MIN_ACTIVITY_WIDTH, Math.floor(room / 3));
    return [
      [
        ["status", status],
        ["title", room - activity - 1],
        ["activity", activity],
        ["calls", calls],
        ["time", narrowTime],
      ],
    ];
  }
  if (isShort)
    return [
      [
        ["status", status],
        ["title", left],
        ["time", narrowTime],
      ],
    ];
  return [
    [
      ["status", status],
      ["title", left],
      ["time", narrowTime],
    ],
    [
      ["activity", width - (calls && calls + 1)],
      ["calls", calls],
    ],
  ];
}

export function drawTask(
  view: TaskView,
  columns: TaskColumns,
  { now, theme }: { now: number; theme: Colors },
): string[] {
  const muted = (text: string) => theme.fg("muted", text);
  const start = (text: string, width: number) => padText(cutText(text, width), width);
  const tool = currentTool(view);
  const drawActivity = (text: string) => {
    const mark = tool ? theme.fg(TOOL_COLORS[tool.state], text.slice(0, 1)) : "";
    return mark + theme.fg("text", tool ? text.slice(1) : text);
  };
  const draw: Record<Field, (width: number) => string> = {
    status: (width) => {
      const bg = view.mode === "background";
      return drawStatus(view, theme, width - (bg ? 3 : 0)) + (bg ? muted(" BG") : "");
    },
    title: (width) => {
      const kind = taskKind(view);
      if (width <= kind.length + 1) return muted(start(kind, width));
      const title = view.title || (view.kind === "shell" ? commandTitle : "");
      const nameWidth = title ? Math.min(width - 5, Math.max(Math.floor(width * 0.65), 17)) : width;
      const name = drawTaskName(view, theme, nameWidth);
      const suffix =
        title && width - visibleWidth(name) > 3
          ? muted(" — ") + theme.bold(cutText(oneLine(printable(title), 80), width - visibleWidth(name) - 3))
          : "";
      return padText(name + suffix, width);
    },
    activity: (width) => drawActivity(start(activityOf(view), width)),
    calls: (width) => muted(callsOf(view).padStart(width)),
    time: (width) => muted(elapsedTime(view, now).padStart(width)),
  };
  return columns.map((row) => row.flatMap(([field, width]) => (width > 0 ? [draw[field](width)] : [])).join(" "));
}

function renderText(text: string, expanded: boolean, kind: TaskView["kind"] = "agent"): string[] {
  if (expanded) return text.trimEnd().split("\n").map(printable);
  const lines = text.trim().split(/\n\s*/);
  const hidden = lines.length - PREVIEW_LINES;
  const brief = kind === "shell" && hidden <= 0 && text.length <= PREVIEW_CHARS;
  const preview = brief ? [text] : lines.slice(0, PREVIEW_LINES);
  if (hidden > 0) {
    // Command errors and retention notices can fill the preview before the actual output starts.
    if (kind === "shell") preview.push((hidden > 1 ? "… " : "") + lines.at(-1)!);
    else preview.push(`… ${hidden} more lines`);
  }
  return preview.map((line) => `  ${printable(oneLine(line, PREVIEW_CHARS))}`);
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

interface OutcomeRow {
  kind?: NonNullable<TaskView["kind"]>;
  agent: string;
  task: string;
  title?: string | undefined;
  number?: number | undefined;
  status: TaskStatus;
}

function outcomeLine(view: OutcomeRow, theme: Colors) {
  const number = view.number === undefined ? "" : theme.fg("muted", ` #${view.number}`);
  return (
    `${drawStatus(view, theme)}${number}  ${drawTaskName(view, theme, 28)}` +
    (view.title ? theme.fg("muted", " — ") + theme.bold(oneLine(printable(view.title), 80)) : "")
  );
}

interface Outcome {
  label: string;
  meta: string;
  reply: string[];
  extra?: string;
}

function outcomeRows({ label, meta, reply, extra = "" }: Outcome, width: number, theme: Colors) {
  if (!meta && !extra) return [label, ...reply];
  const muted = (text: string) => theme.fg("muted", printable(text));
  const details = muted([meta, extra].filter(Boolean).join(" · "));
  const combined = spread(label, details, width, 3);
  if (combined) return [combined, ...reply];
  // A long model name must not push the measured usage off an otherwise wide enough row.
  const measured = meta && extra && spread(label, muted(meta), width, 3);
  return measured ? [measured, ...reply, `   ${muted(extra)}`] : [label, ...reply, `   ${details}`];
}

function commandOutcome(
  command: string,
  number: number,
  status: TaskStatus,
  text: string,
  expanded: boolean,
  theme: Colors,
): Outcome {
  const [heading, ...lines] = text.split("\n");
  // A result hook can replace the whole excerpt, including the heading.
  const match = heading?.match(new RegExp(`^Command #${number} ${status}(?: \\(([^()]*)\\))?\\.$`));
  const meta = match?.[1] ?? "";
  const code = meta.match(/\bexit code (\d+)$/)?.[1];
  if (!expanded && status === "failed" && code && lines[0] === `Command exited with code ${code}.`) lines.shift();
  const body = match ? lines.join("\n") : text;
  return {
    label: outcomeLine({ kind: "shell", agent: "", task: command, title: commandTitle, number, status }, theme),
    meta,
    reply: body ? renderText(body, expanded, "shell") : [],
  };
}

export function renderCommandResult(
  result: Pick<CallResult, "content"> & { details: unknown },
  dispatch: Dispatch | undefined,
  expanded: boolean,
  theme: Colors,
  shortcut = "",
) {
  const command = commandResultOf(result, dispatch);
  if (command) {
    const call = { command, content: result.content, details: undefined, isError: command.status !== "completed" };
    return resultText((width) => renderGroup([call], { expanded, theme, width, shortcut }));
  }
  const text = result.content.flatMap((block) => (block.type === "text" ? [block.text ?? ""] : [])).join("\n");
  const receipt = backgroundReceiptOf(result, dispatch);
  return new Text(receipt ? renderBackgroundReceipt(receipt, theme) : renderText(text, expanded).join("\n"), 0, 0);
}

export function renderBackgroundReceipt({ numbers, moved }: BackgroundReceipt, theme: Colors): string {
  return (
    theme.fg("accent", "↳ ") +
    theme.fg(
      "muted",
      moved === undefined ? "Background · " : moved ? "Moved to background · " : "Started in background · ",
    ) +
    theme.fg("accent", numbers.map((number) => `#${number}`).join(", "))
  );
}

export function renderResult(
  views: readonly TaskResult[],
  {
    expanded = false,
    marksPartial = false,
    theme = NO_COLORS,
    width = 110,
  }: { expanded?: boolean; marksPartial?: boolean; theme?: Colors; width?: number } = {},
): string[] {
  return views.flatMap((view, index) => {
    const extra = [cacheUsage(view.usage), formatThinkingLevel(view), view.model].filter(Boolean).join(" · ");
    const reply = renderReply(
      view,
      expanded,
      marksPartial && view.status !== "completed" ? [COMPLETENESS_LABELS.partial] : [],
    );
    return [
      ...(expanded && index > 0 ? [""] : []),
      ...outcomeRows({ label: outcomeLine(view, theme), meta: crewMetrics(view), reply, extra }, width, theme),
    ];
  });
}

export type DispatchPhase =
  "Preparing" | "Awaiting approval" | "Denied" | "Queued" | "Dispatched" | "Cancelled" | "Not started";

export interface CallLabel {
  numbers?: readonly (number | undefined)[];
  phases?: readonly DispatchPhase[];
  startedInBackground?: boolean;
  /** How many of the tasks are shown, unless all are. */
  shown?: number;
}

/** The label of a call. Its arguments can still be streaming, or be ones that the tool will reject. */
export function renderCall(
  args: Record<string, unknown>,
  {
    expanded,
    numbers = [],
    shown,
    phases,
    startedInBackground,
    theme = NO_COLORS,
  }: CallLabel & { expanded: boolean; theme?: Colors },
): string[] {
  const requests = listIn(args, "tasks") ?? [args];
  const lines = requests.slice(0, shown).flatMap((request, index) => {
    const textOf = (key: string) => tryRead(() => String(valueIn(request, key) ?? "")) ?? "";
    const label =
      dispatchLine(
        phases ? `${phases[index] ?? "Preparing"} crew member` : "Crew member",
        oneLine(printable(textOf("agent") || "…"), 200),
        textOf("title"),
        theme,
      ) +
      (!textOf("title") ? theme.fg("muted", numberPart(numbers[index])) : "") +
      (startedInBackground && phases?.[index] === "Dispatched" ? theme.fg("accent", "  BG") : "");
    if (!expanded) return [label];
    const [model, thinkingLevel] = [textOf("model"), textOf("thinkingLevel")];
    const settings = [model, thinkingLevel && `thinking ${thinkingLevel}`]
      .filter(Boolean)
      .map((text) => ` · ${printable(text)}`);
    return [
      `${label}${settings.join("")}`,
      ...(textOf("task") || "…").split("\n").map((line) => `  ${printable(line)}`),
    ];
  });
  return lines;
}

export function dispatchLine(action: string, name: string, title: string, theme: Colors, width = Infinity): string {
  const prefix = `${action} `;
  const room = width - visibleWidth(prefix);
  const shownTitle = oneLine(printable(title), 80);
  const suffix = shownTitle && room >= visibleWidth(shownTitle) + 4 ? ` — ${shownTitle}` : "";
  const shownName = cutText(commandPreview(name), room - visibleWidth(suffix));
  return (
    theme.fg("muted", cutText(prefix, width)) +
    theme.fg("accent", theme.bold(shownName)) +
    (suffix ? theme.fg("muted", " — ") + theme.bold(shownTitle) : "")
  );
}

export function renderCallResult(result: CallResult, layout: ResultLayout): string[] {
  const { expanded } = layout;
  const { tasks, text } = finalizedCall(result);
  return [
    ...(text ? [`${result.isError ? `${ICONS.failed} ` : ""}Result of the call`, ...renderText(text, expanded)] : []),
    // Tasks have replies next to a text of the whole call only if these were too long to return.
    ...renderResult(tasks, { ...layout, marksPartial: text !== undefined }),
  ];
}

const countStatuses = (
  statuses: TaskStatus[],
  order: readonly TaskStatus[],
  describe = (count: number, status: TaskStatus) => `${count} ${status}`,
) =>
  order.flatMap((counted) => {
    const count = statuses.filter((status) => status === counted).length;
    return count > 0 ? [describe(count, counted)] : [];
  });

interface ResultLayout {
  expanded: boolean;
  theme?: Colors;
  width?: number;
  shortcut?: string;
}

function resultHeading(
  label: "Results" | "Background results",
  statuses: TaskStatus[],
  { expanded, theme = NO_COLORS, width = 110, shortcut }: ResultLayout,
  unverified = 0,
) {
  const counts = countStatuses(statuses, FINAL_STATUSES, (count, status) =>
    theme.fg(STATUS_COLORS[status], `${count} ${status}`),
  );
  if (unverified) counts.push(theme.fg("muted", `${callsText(unverified)} without statuses`));
  const heading = [`${brand(theme)}  ${theme.bold(label)}`, ...counts].join(theme.fg("muted", " · "));
  if (!shortcut) return [heading];
  const hint =
    theme.fg("accent", shortcut.split("/").map(nameKey).join("/")) +
    theme.fg("muted", expanded ? " Collapse" : " Expand");
  const combined = spread(heading, hint, width);
  return combined ? [combined] : [heading, hint];
}

export function renderGroup(
  results: readonly GroupResult[],
  layout: ResultLayout & { commandLabels?: ReadonlyMap<number, string> },
  warning?: string,
): string[] {
  const { expanded, theme = NO_COLORS, width = 110, commandLabels } = layout;
  const statuses = results.flatMap(({ details, command }): TaskStatus[] => {
    if (command) return [command.status];
    return details?.mode === "none" ? ["failed"] : (details?.tasks ?? []).map(({ status }) => status);
  });
  const unverified = results.filter(({ details, command }) => !details && !command).length;
  return [
    ...resultHeading("Results", statuses, layout, unverified),
    ...(warning ? [warning] : []),
    ...results.flatMap((result, index) => {
      const gap = expanded || index === 0 ? [""] : [];
      if (result.command) {
        const { number, status, text } = result.command;
        const name = result.command.name ?? commandLabels?.get(number) ?? `#${number}`;
        const row = commandOutcome(name, number, status, text, expanded, theme);
        return [...gap, ...outcomeRows(row, width, theme)];
      }
      if (result.details) return [...gap, ...renderCallResult(result, layout)];
      return [
        ...gap,
        "Result of the call (individual task statuses are unavailable)",
        ...renderText(finalizedCall(result).text ?? "", expanded),
        ...(result.replies ?? []).flatMap((reply) => [
          reply.output ? COMPLETENESS_LABELS[reply.completeness] : "Error of a task",
          ...renderReply(reply, expanded),
        ]),
      ];
    }),
  ];
}

interface BoardOptions extends Partial<Pick<BoardSettings, "mode" | "order">> {
  backgroundShortcut?: BackgroundShortcut;
  maxRows?: number;
}

interface HeaderParts {
  statuses: TaskStatus[];
  /** How many tasks are neither listed nor counted below the others. */
  more: number;
  width: number;
  theme: Colors;
}

function boardHeader({ statuses, more, width, theme }: HeaderParts): string {
  const muted = (text: string) => theme.fg("muted", text);
  const counts = muted([...countStatuses(statuses, LIVE_PRIORITY), ...(more ? [`+${more} more`] : [])].join(" · "));
  const symbols = countStatuses(statuses, LIVE_PRIORITY, (count, status) => `${ICONS[status]}${count}`).join(" ");
  const shortCounts = muted(more ? `${symbols} +${more}` : symbols);
  const command = theme.fg("accent", COMMAND);
  const named = [counts, shortCounts].flatMap((text) => {
    const left = `${brand(theme)}  ${text}`;
    return [spread(left, command + muted(" to inspect"), width), spread(left, command, width)];
  });
  // The counts are nowhere else, unlike the name of the command.
  const fitting = [...named, spread(shortCounts, command, width)].find((line) => line !== undefined);
  return fitting ?? (visibleWidth(shortCounts) <= width ? shortCounts : muted(symbols));
}

const isEnded = ({ status }: TaskView) => status === "completed" || status === "cancelled";

/** At most `rows` lines: a header with the counts, the tasks, and a count of those that are left out. */
export function renderLive(
  views: readonly TaskView[],
  {
    now,
    rows,
    width,
    theme = NO_COLORS,
    mode = "compact",
    order = "active",
    backgroundShortcut = "off",
    maxRows = Infinity,
  }: { now: number; rows: number; width: number; theme?: Colors } & BoardOptions,
): string[] {
  if (rows < 1) return [];
  const newest = (mode === "full" ? views : views.filter((view) => !isEnded(view))).toReversed();
  const ranked =
    order === "newest"
      ? newest
      : newest.toSorted((a, b) => LIVE_PRIORITY.indexOf(a.status) - LIVE_PRIORITY.indexOf(b.status));
  // The count of the others joins the header if a line of its own would take the place of the only task.
  const hasMoreLine = rows > 2 && ranked.length > Math.min(maxRows, rows - 1);
  const room = rows - (hasMoreLine ? 2 : 1);
  const wanted = Math.min(maxRows, ranked.length);
  const kept = ranked.slice(0, wanted > room && room >= MIN_ROWS_FOR_RULES ? room - 2 : Math.min(wanted, room));
  const hidden = ranked.slice(kept.length).map(({ status }) => status);

  const lead = Math.max(0, ...views.map(({ id }) => id.length)) + 2;
  const available = width - lead;
  const fullColumns = fitColumns(kept, { width: available, now, isShort: false });
  const isShort = kept.length * fullColumns.length > room;
  const columns = isShort ? fitColumns(kept, { width: available, now, isShort }) : fullColumns;
  const spareRows = room - kept.length * columns.length;
  const muted = (text: string) => theme.fg("muted", text);
  const tasks = theme.fg("accent", COMMAND) + muted(" Tasks");
  const move =
    backgroundShortcut === "off" ? "" : theme.fg("accent", nameKey(backgroundShortcut)) + muted(" Background all  ");
  const footer = spareRows && kept.length ? [visibleWidth(move + tasks) <= width ? move + tasks : tasks] : [];
  const rules = spareRows - footer.length;
  const more = [`${hidden.length} more`, ...countStatuses(hidden, LIVE_PRIORITY)].join(" · ");
  const viewAll = theme.fg("accent", COMMAND) + muted(` to view all ${views.length}`);
  return [
    ...(rules > 0 ? [rule(width, theme)] : []),
    boardHeader({ statuses: views.map(({ status }) => status), more: hasMoreLine ? 0 : hidden.length, width, theme }),
    ...kept.flatMap((view) =>
      drawTask(view, columns, { now, theme }).map(
        (line, index) => (index === 0 ? muted(padText(`#${view.id}`, lead)) : " ".repeat(lead)) + line,
      ),
    ),
    ...(hasMoreLine && rules > 1 ? [rule(width, theme)] : []),
    ...(hasMoreLine ? [spread(muted(more), viewAll, width) ?? muted(`${hidden.length} more in ${COMMAND}`)] : []),
    ...footer,
  ];
}

const automaticRows = (lines: number) => (lines < 15 ? 2 : lines < 25 ? 4 : lines < 40 ? 5 : lines < 60 ? 6 : 10);

export function refreshElapsedTimes(tui: TUI): () => void {
  const clock = setInterval(() => tui.requestRender(), 1000);
  clock.unref();
  return () => clearInterval(clock);
}

export function createLiveArea(
  tui: TUI,
  theme: Theme,
  tasks: () => TaskView[],
  settings: (views: TaskView[]) => Partial<BoardSettings> & {
    backgroundShortcut?: BackgroundShortcut;
    waiting?: boolean;
  } = () => ({}),
): Component & { dispose(): void } {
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
    const rows = Math.max(0, tui.terminal.rows - around.length);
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
      const views = tasks();
      const { maxTasks = "auto", waiting, ...options } = settings(views);
      if (!views.length && !waiting) return [];
      const { rows, scrolledOff } = measure(width);
      if (rows === 0) return [];
      const lines = waiting ? [theme.fg("warning", "↳ Background results · waiting for Pi to finish this turn")] : [];
      if (views.length) {
        const maxRows = maxTasks === "auto" ? automaticRows(tui.terminal.rows) : maxTasks;
        lines.push(
          ...renderLive(views, { now: Date.now(), rows: rows - lines.length, width, maxRows, theme, ...options }),
        );
      }
      return [...scrolledOff, ...lines.map((line) => truncateToWidth(line, width, ""))];
    },
    invalidate() {},
    dispose: refreshElapsedTimes(tui),
  };
}
