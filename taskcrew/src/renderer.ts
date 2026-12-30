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
import type { BoardSettings, LastTool, ThinkingLevel, ToolActivity, Usage } from "./types.js";
import {
  FINAL_STATUSES,
  finalizedCall,
  listIn,
  tryRead,
  valueIn,
  type CallResult,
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
  commandOutput?: import("./command-output.js").CommandOutputInfo;
  error?: string;
  /** The file in which the child saves its session, and since when, if it does. */
  history?: { file: string; startedAt: number };
  /** Set if the view comes from the parent's session, which does not tell the tool calls. */
  isRestored?: true;
}

/** What is saved of a finished task, without its progress. Sessions saved by older versions have no numbers. */
export type TaskResult = Omit<
  TaskView,
  "id" | "kind" | "mode" | "tools" | "toolCount" | "lastTool" | "history" | "isRestored" | "commandOutput"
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

export const renderCompletion: MessageRenderer = ({ customType, content }, { outputPad }, theme) => {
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
};

const oneLine = (text: string, max: number) => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

/** Without the escape sequences that Pi adds to a text it cuts, because they would end the background of a row. */
export const cutText = (text: string, width: number) => stripTerminalSequences(truncateToWidth(text, width, "…"));
export const padText = (text: string, width: number) => text + " ".repeat(Math.max(0, width - visibleWidth(text)));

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
export function spread(left: string, right: string, width: number): string | undefined {
  const gap = width - visibleWidth(left) - visibleWidth(right);
  return gap >= 2 ? left + " ".repeat(gap) + right : undefined;
}

const statusText = (status: TaskStatus) => `${ICONS[status]} ${capitalize(status)}`;
export const drawStatus = (status: TaskStatus, theme: Colors) => theme.fg(STATUS_COLORS[status], statusText(status));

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

export const elapsedTime = ({ startedAt, endedAt }: Pick<TaskView, "startedAt" | "endedAt">, now: number) =>
  startedAt === undefined ? "" : formatDuration((endedAt ?? now) - startedAt);

const tokens = (count: number) => (count < 1000 ? String(count) : `${(count / 1000).toFixed(1)}k`);

export function formatUsage({ input, output, cacheRead, cacheWrite, cost }: Usage): string {
  return [
    (input || output) && `↑${tokens(input)} ↓${tokens(output)}`,
    cacheRead && `cache read ${tokens(cacheRead)}`,
    cacheWrite && `cache write ${tokens(cacheWrite)}`,
    cost && `$${cost.toFixed(4)}`,
  ]
    .filter(Boolean)
    .join(" ");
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
  return view.status === "queued" || isUncounted ? "" : callsText(countCalls(view));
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
  const tool = currentTool(view);
  if (tool) return `${TOOL_MARKS[tool.state]} ${tool.action}`;
  if (view.status === "running") return countCalls(view) === 0 ? "Waiting for first activity" : "";
  if (view.status === "queued") return "Waiting for a slot";
  if (view.status === "completed") return "Finished";
  if (view.status === "unknown") return "Outcome not recorded";
  return oneLine(printable(view.error ?? ""), 200);
}

const nameOf = ({ title, agent }: TaskView) => oneLine(printable(title || agent), 80);

type Field = "status" | "title" | "agent" | "activity" | "calls" | "time";
/** The fields in each row of a task, with their widths. */
export type TaskColumns = [field: Field, width: number][][];

/**
 * The same columns for all of the tasks. A narrower terminal has no room for the agent, and an even narrower one shows
 * the activity and the calls in a second row, unless the tasks have to stay short.
 */
export function fitColumns(
  views: readonly TaskView[],
  {
    width,
    now,
    isShort,
    numberOf = () => "",
  }: { width: number; now: number; isShort: boolean; numberOf?: (view: TaskView) => string },
): TaskColumns {
  const widest = (texts: string[]) => Math.max(0, ...texts.map(visibleWidth));
  const calls = widest(views.map(callsOf));
  const time = widest(views.map((view) => elapsedTime(view, now)));

  const [wideCalls, wideTime] = [Math.max(9, calls), Math.max(8, time)];
  const room = width - STATUS_WIDTH - wideCalls - wideTime - 4;
  if (room >= 32) {
    const hasAgent = room >= 46;
    const agent = hasAgent ? Math.floor((room - 1) / 3.5) : 0;
    const title = hasAgent ? Math.ceil(((room - 1) * 1.3) / 3.5) : Math.ceil(room / 2);
    const activity = room - title - (hasAgent ? agent + 1 : 0);
    return [
      [
        ["status", STATUS_WIDTH],
        ["title", title],
        ["agent", agent],
        ["activity", activity],
        ["calls", wideCalls],
        ["time", wideTime],
      ],
    ];
  }

  // The symbol says the same as the word next to it.
  const status = width >= 32 ? STATUS_WIDTH : 1;
  // Room for minutes keeps the titles from moving after the first one.
  const narrowTime = time && Math.max(7, time);
  const left = width - status - 1 - (narrowTime && narrowTime + 1);
  if (isShort) {
    // With less room, the activity would be cut to a few letters that say nothing.
    const hasActivity = left >= 16;
    const names = widest(views.map((view) => nameOf(view) + numberOf(view)));
    // The calls never take room from the titles, so they do not change which of these look the same.
    const title = Math.min(names, hasActivity ? Math.ceil((left - 1) * 0.6) : left);
    const activity = hasActivity ? Math.min(MIN_ACTIVITY_WIDTH, widest(views.map(activityOf))) : 0;
    const roomForCalls = left - title - 1 - (activity && activity + 1);
    const shownCalls = calls <= roomForCalls ? calls : 0;
    const rest = left - (shownCalls && shownCalls + 1);
    // Next to blank activities, a single cell can be left, which is too few for a column and the space before it.
    const spare = hasActivity && rest - title === 1 ? 1 : 0;
    return [
      [
        ["status", status],
        ["title", hasActivity ? title : rest],
        ["activity", hasActivity ? rest - 1 - title : 0],
        ["calls", shownCalls + spare],
        ["time", narrowTime],
      ],
    ];
  }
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
  { now, theme, number = "" }: { now: number; theme: Colors; number?: string },
): string[] {
  const muted = (text: string) => theme.fg("muted", text);
  const start = (text: string, width: number) => padText(cutText(text, width), width);
  const tool = currentTool(view);
  const drawActivity = (text: string) => {
    const mark = tool ? theme.fg(TOOL_COLORS[tool.state], text.slice(0, 1)) : "";
    return mark + theme.fg("text", tool ? text.slice(1) : text);
  };
  const draw: Record<Field, (width: number) => string> = {
    status: (width) => theme.fg(STATUS_COLORS[view.status], start(statusText(view.status).slice(0, width), width)),
    // The number is what tells the task apart, so only the title is cut.
    title: (width) => theme.bold(start(cutText(nameOf(view), width - number.length) + number, width)),
    agent: (width) => muted(start(view.title ? oneLine(printable(view.agent), 80) : "", width)),
    activity: (width) => drawActivity(start(activityOf(view), width)),
    calls: (width) => muted(callsOf(view).padStart(width)),
    time: (width) => muted(elapsedTime(view, now).padStart(width)),
  };
  return columns.map((row) => row.flatMap(([field, width]) => (width > 0 ? [draw[field](width)] : [])).join(" "));
}

/**
 * The tasks whose titles can look the same once cut to the width. Judged by the least room that a title can get, and
 * among all tasks, so that a task does not gain or lose its number as tools and rows come and go.
 */
function lookalikes(views: readonly TaskView[], width: number, now: number): TaskView[] {
  const fields = fitColumns(views, { width, now, isShort: true }).flat();
  const room = fields.find(([field]) => field === "title")![1];
  const titles = views.map((view) => cutText(nameOf(view), room));
  return views.filter((_view, index) => titles.indexOf(titles[index]!) !== titles.lastIndexOf(titles[index]!));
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
    const label = `${ICONS[view.status]} ${view.agent} ${view.status}${titlePart(view.title) || numberPart(view.number)}`;
    const line = printable([label, metaLine(view, now)].filter(Boolean).join(" · "));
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
  const requests = listIn(args, "tasks") ?? [args];
  const lines = requests.slice(0, shown).flatMap((request, index) => {
    const textOf = (key: string) => tryRead(() => String(valueIn(request, key) ?? "")) ?? "";
    const label = `Crew member ${textOf("agent") || "…"}${titlePart(textOf("title")) || numberPart(numbers[index])}`;
    if (!expanded) return [label];
    const [model, thinkingLevel] = [textOf("model"), textOf("thinkingLevel")];
    const settings = [model, thinkingLevel && `thinking ${thinkingLevel}`].filter(Boolean).map((text) => ` · ${text}`);
    return [`${label}${settings.join("")}`, ...(textOf("task") || "…").split("\n").map((line) => `  ${line}`)];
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

const countStatuses = (
  statuses: TaskStatus[],
  order: readonly TaskStatus[],
  describe = (count: number, status: TaskStatus) => `${count} ${status}`,
) =>
  order.flatMap((counted) => {
    const count = statuses.filter((status) => status === counted).length;
    return count > 0 ? [describe(count, counted)] : [];
  });

export function renderGroup(results: readonly CallResult[], { expanded }: { expanded: boolean }): string[] {
  const statuses = results.flatMap(({ details }): TaskStatus[] =>
    details?.mode === "none" ? ["failed"] : (details?.tasks ?? []).map(({ status }) => status),
  );
  const counts = countStatuses(statuses, FINAL_STATUSES);
  const unverified = results.filter(({ details }) => !details).length;
  if (unverified > 0) counts.push(`${callsText(unverified)} without statuses`);
  return [
    `TaskCrew: ${counts.join(" · ")}`,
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

interface BoardOptions extends Partial<Pick<BoardSettings, "mode" | "order">> {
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

  const numbered = lookalikes(views, width, now);
  const numberOf = (view: TaskView) => (!view.title || numbered.includes(view) ? numberPart(view.id) : "");
  const fullColumns = fitColumns(kept, { width, now, isShort: false });
  const isShort = kept.length * fullColumns.length > room;
  const columns = isShort ? fitColumns(kept, { width, now, isShort, numberOf }) : fullColumns;
  const spareRows = room - kept.length * columns.length;

  const muted = (text: string) => theme.fg("muted", text);
  const more = [`${hidden.length} more`, ...countStatuses(hidden, LIVE_PRIORITY)].join(" · ");
  const viewAll = theme.fg("accent", COMMAND) + muted(` to view all ${views.length}`);
  return [
    ...(spareRows > 0 ? [rule(width, theme)] : []),
    boardHeader({ statuses: views.map(({ status }) => status), more: hasMoreLine ? 0 : hidden.length, width, theme }),
    ...kept.flatMap((view) => drawTask(view, columns, { now, theme, number: numberOf(view) })),
    ...(hasMoreLine && spareRows > 1 ? [rule(width, theme)] : []),
    ...(hasMoreLine ? [spread(muted(more), viewAll, width) ?? muted(`${hidden.length} more in ${COMMAND}`)] : []),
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
  settings: () => Partial<BoardSettings> = () => ({}),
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
      if (tasks().length === 0) return [];
      const { rows, scrolledOff } = measure(width);
      if (rows === 0) return [];
      const { maxTasks = "auto", ...options } = settings();
      const maxRows = maxTasks === "auto" ? automaticRows(tui.terminal.rows) : maxTasks;
      const lines = renderLive(tasks(), { now: Date.now(), rows, width, maxRows, theme, ...options });
      return [...scrolledOff, ...lines.map((line) => truncateToWidth(line, width, ""))];
    },
    invalidate() {},
    dispose: refreshElapsedTimes(tui),
  };
}
