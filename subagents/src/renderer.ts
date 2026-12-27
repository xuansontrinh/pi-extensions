import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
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
  toolCount?: number;
  output: string;
  error?: string;
}

/** What is saved of a finished task, without its progress. Sessions saved by older versions have no numbers. */
export type TaskResult = Omit<TaskView, "id" | "tools" | "toolCount"> & { number?: number };

export type Colors = Pick<Theme, "fg">;

export const ICONS: Record<TaskStatus, string> = {
  queued: "○",
  running: "▶",
  completed: "✓",
  failed: "✗",
  cancelled: "⊘",
};
const STATUS_COLORS: Record<TaskStatus, ThemeColor> = {
  queued: "dim",
  running: "accent",
  completed: "success",
  failed: "error",
  cancelled: "warning",
};
const TOOL_MARKS: Record<ToolActivity["state"], string> = { running: "…", done: "✓", failed: "✗" };
const TOOL_COLORS: Record<ToolActivity["state"], ThemeColor> = { running: "accent", done: "success", failed: "error" };
const PREVIEW_LINES = 2;
/** A longer agent name or title gives way to the rest of a live row, but not entirely. */
const MIN_NAME_WIDTH = 4;
/** What the elapsed time and the number of calls take up on a live row, unless a task runs for hours. */
const STATS_WIDTH = 22;
/** Which tasks the live area keeps when it has no room for all of them. */
const LIVE_PRIORITY: TaskStatus[] = ["running", "failed", "queued", "completed", "cancelled"];
const COMMAND = "/subagents";

/** Models write most of what is shown, and a control sequence in it could redraw the parent's terminal. */
export const printable = (line: string) =>
  replaceControlCharacters(stripTerminalSequences(line).replaceAll("\t", "   "));

/** Colors the symbol of a status that the line starts with. */
export function colorSymbol(line: string, theme: Colors): string {
  const status = LIVE_PRIORITY.find((status) => line.startsWith(ICONS[status]));
  return status ? theme.fg(STATUS_COLORS[status], ICONS[status]) + line.slice(ICONS[status].length) : line;
}

const actionOf = ({ label, name }: ToolActivity) => oneLine(printable(label ?? name), 200);

/** The mark stays in sight however long the action is. The time gives way if it would take half of the row. */
export function toolLine(tool: ToolActivity, width: number, theme: Colors, now: number): string {
  const time = elapsedTime(tool, now);
  const timePart = time && time.length < width / 2 ? ` ${time}` : "";
  const action = truncateToWidth(actionOf(tool), width - 2 - timePart.length, "…");
  return `${action} ${theme.fg(TOOL_COLORS[tool.state], TOOL_MARKS[tool.state])}${timePart}`;
}

export const countCalls = ({ tools, toolCount = tools.length }: Pick<TaskView, "tools" | "toolCount">) => toolCount;
export const callsText = (count: number) => `${count} ${count === 1 ? "call" : "calls"}`;

const oneLine = (text: string, max: number) => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

function formatDuration(ms: number): string {
  const seconds = Math.floor(Math.max(0, ms) / 1000);
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

const elapsedTime = ({ startedAt, endedAt }: Pick<TaskView, "startedAt" | "endedAt">, now: number) =>
  startedAt !== undefined && formatDuration((endedAt ?? now) - startedAt);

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

export function metaLine(view: TaskResult, now: number, calls = ""): string {
  const thinkingLevel = view.reportedThinkingLevel ?? view.thinkingLevel;
  return [
    elapsedTime(view, now),
    calls,
    formatUsage(view.usage),
    thinkingLevel && `thinking ${thinkingLevel}`,
    // Last, because a long identifier would push the rest off a line cut to the terminal's width.
    view.model,
  ]
    .filter(Boolean)
    .join(" · ");
}

const titlePart = (title: unknown, max = 80) => (title ? ` — ${oneLine(String(title), max)}` : "");
const numberPart = (number: string | number | undefined) => (number === undefined ? "" : ` #${number}`);

/** Many running tools must not push the task off a narrow row. */
const maxActivity = (width: number) => Math.min(30, Math.floor(width / 4));

const liveTitle = ({ title = "" }: TaskView, width: number) =>
  oneLine(printable(title), Math.min(80, Math.max(20, width - 70)));

interface LiveParts {
  agent: string;
  number: string;
  title: string;
  activity: string;
}

/** Leaves out what does not fit, the least important parts first, and shortens the names to the room that is left. */
function fitLabel(status: TaskStatus, { agent, number, title, activity }: LiveParts, room: number) {
  let left = room - visibleWidth(ICONS[status]);
  let isWhole = true;
  const take = (width: number) => {
    const fits = width <= left;
    if (fits) left -= width;
    else isWhole = false;
    return fits;
  };
  const keep = (part: string) => (take(visibleWidth(part)) ? part : "");
  const reserve = (lead: string, name: string) => {
    const least = Math.min(MIN_NAME_WIDTH, visibleWidth(name));
    const isKept = least > 0 && take(visibleWidth(lead) + least);
    return () => {
      if (!isKept) return "";
      const width = Math.min(visibleWidth(name), least + left);
      left -= width - least;
      return lead + truncateToWidth(name, width, "…");
    };
  };

  const shownNumber = keep(number);
  const fillAgent = reserve(" ", agent);
  const fillTitle = reserve(" — ", title);
  const shownActivity = keep(activity);
  // The symbol before it says the same.
  const shownStatus = keep(` ${status}`);
  const shownTitle = fillTitle();
  const label = ICONS[status] + fillAgent() + shownStatus + shownNumber + shownActivity + shownTitle;
  return { label, isWhole };
}

export function renderProgress(
  views: readonly TaskView[],
  { now, width = Infinity, numbered = [] }: { now: number; width?: number; numbered?: readonly TaskView[] },
): string[] {
  return views.map((view) => {
    const tools = view.tools.flatMap((tool) => (tool.state === "running" ? [actionOf(tool)] : []));
    const parts = {
      agent: printable(view.agent),
      number: !view.title || numbered.includes(view) ? numberPart(view.id) : "",
      title: liveTitle(view, width),
      activity:
        view.status === "running" && tools.length > 0 ? ` (${oneLine(tools.join(", "), maxActivity(width))})` : "",
    };
    const calls = view.status === "queued" ? "" : callsText(countCalls(view));
    const stats = [elapsedTime(view, now), calls].filter(Boolean);
    const roomNextTo = (text: string) => width - visibleWidth(text);

    const { label, isWhole } = fitLabel(view.status, parts, roomNextTo(stats.map((stat) => ` · ${stat}`).join("")));
    if (isWhole) return printable([label, metaLine(view, now, calls)].filter(Boolean).join(" · "));
    const shortStats = stats.map((stat) => ` ${stat}`).join("");
    return printable(fitLabel(view.status, parts, roomNextTo(shortStats)).label + shortStats);
  });
}

/**
 * The tasks whose titles can look the same once cut to the width. Judged by the least room that a title can get, and
 * among all tasks, so that a task does not gain or lose its number as tools and rows come and go.
 */
function lookalikes(views: readonly TaskView[], width: number): TaskView[] {
  const namesWidth = visibleWidth(`${ICONS.running}  — `) + 2 * MIN_NAME_WIDTH;
  const spare = width - STATS_WIDTH - namesWidth;
  const optionalWidth = visibleWidth(` running (${"x".repeat(maxActivity(width))})`);
  // Too little room for a part of each title leaves only the numbers to tell the tasks apart.
  const room = spare < 0 ? 0 : MIN_NAME_WIDTH + Math.max(0, spare - optionalWidth);
  const titles = views.map((view) => truncateToWidth(liveTitle(view, width), room, "…"));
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

interface BoardOptions {
  /** Compact only counts the tasks that were completed or cancelled. */
  mode?: "compact" | "full";
  /** Which tasks come first: the active and failed ones, or the newest. */
  order?: "active" | "newest";
  /** The most tasks to list, however much room there is. */
  maxRows?: number;
}

const isEnded = ({ status }: TaskView) => status === "completed" || status === "cancelled";

/** At most `rows` lines: a header with the counts, the tasks, and a count of those that are left out. */
export function renderLive(
  views: readonly TaskView[],
  {
    now,
    rows,
    width = Infinity,
    mode = "compact",
    order = "active",
    maxRows = Infinity,
  }: { now: number; rows: number; width?: number } & BoardOptions,
): string[] {
  if (rows < 1) return [];
  const candidates = mode === "full" ? views : views.filter((view) => !isEnded(view));
  const ordered =
    order === "newest"
      ? candidates.toReversed()
      : candidates.toSorted((a, b) => Number(isEnded(a)) - Number(isEnded(b)));
  const ranked =
    order === "newest"
      ? ordered
      : ordered.toSorted((a, b) => LIVE_PRIORITY.indexOf(a.status) - LIVE_PRIORITY.indexOf(b.status));
  // The count of the others joins the header if a line of its own would take the place of the only task.
  const hasMoreLine = rows > 2 && ranked.length > Math.min(maxRows, rows - 1);
  const kept = ranked.slice(0, Math.min(maxRows, rows - (hasMoreLine ? 2 : 1)));
  const hidden = ranked.length - kept.length;
  const more = `+${hidden} more`;
  const moreInHeader = hidden > 0 && !hasMoreLine ? [more] : [];
  const statuses = views.map(({ status }) => status);
  const symbols = countStatuses(statuses, LIVE_PRIORITY, (count, status) => `${ICONS[status]}${count}`).join(" ");
  const headers = [
    [COMMAND, ...countStatuses(statuses, LIVE_PRIORITY), ...moreInHeader].join(" · "),
    [COMMAND, symbols, ...moreInHeader].join(" · "),
    // The counts are nowhere else, unlike the name of the command.
    [symbols, ...(moreInHeader.length > 0 ? [`+${hidden}`] : [])].join(" "),
  ];
  return [
    headers.find((header) => visibleWidth(header) <= width) ?? headers.at(-1)!,
    ...renderProgress(
      ordered.filter((view) => kept.includes(view)),
      { now, width, numbered: lookalikes(views, width) },
    ),
    ...(hasMoreLine ? [`${more} in ${COMMAND}`] : []),
  ];
}

/** How many tasks the live area lists in a terminal of the given height. */
const automaticRows = (lines: number) => (lines < 15 ? 2 : lines < 25 ? 4 : lines < 40 ? 5 : lines < 60 ? 6 : 10);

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
      const maxRows = automaticRows(tui.terminal.rows);
      const lines = renderLive(tasks(), { now: Date.now(), rows, width, maxRows }).map((line) => {
        // Without an ellipsis, which would hide the end of a task that just fits.
        const cut = truncateToWidth(line, width, "");
        const colored = colorSymbol(cut, theme);
        return colored === cut ? theme.fg("muted", cut) : colored;
      });
      return [...scrolledOff, ...lines];
    },
    invalidate() {},
    dispose: refreshElapsedTimes(tui),
  };
}
