import {
  CURSOR_MARKER,
  KeybindingsManager,
  matchesKey,
  sliceByColumn,
  stripTerminalSequences,
  truncateToWidth,
  TUI_KEYBINDINGS,
  visibleWidth,
  wrapTextWithAnsi,
  type Component,
} from "@earendil-works/pi-tui";
import { commandOutputNotice } from "./command-output.js";
import { readTaskHistory, type ChildHistory } from "./history-reader.js";
import {
  brand,
  capitalize,
  commandText,
  countCalls,
  cutText,
  drawStatus,
  drawTask,
  elapsedTime,
  fitColumns,
  formatThinkingLevel,
  formatTimeout,
  formatUsage,
  nameKey,
  NO_COLORS,
  padText,
  printable,
  rule,
  shortPath,
  spread,
  toolLine,
  waitingForSlot,
  type Colors,
  type TaskStatus,
  type TaskView,
} from "./renderer.js";
import type { ToolActivity } from "./types.js";

/** Older output is dropped, so a long-running task cannot make every repaint slow. */
const MAX_OUTPUT_CHARS = 100_000;
const RECENT_CALLS = 4;
/** Pi's shortcuts that the user can configure. */
const SELECT_ACTIONS = [
  "tui.select.up",
  "tui.select.down",
  "tui.select.pageUp",
  "tui.select.pageDown",
  "tui.select.confirm",
  "tui.select.cancel",
] as const;
type SelectAction = (typeof SELECT_ACTIONS)[number];
type OwnKey = "left" | "right" | "tab" | "b" | "f" | "h" | "l" | "n" | "p" | "s" | "x" | "y";
type Hint = [use: string, ...shortcuts: (SelectAction | OwnKey)[]];
const SELECT_HINT: Hint = ["Select", "tui.select.up", "tui.select.down"];
const SCROLL_HINT: Hint = ["Scroll", "tui.select.pageUp", "tui.select.pageDown"];
const BACK_HINT: Hint = ["Back", "tui.select.cancel"];
const SWITCH_HINT: Hint = ["Switch task", "left", "right"];
const TASK_FOOTER: Hint[] = [SCROLL_HINT, ["List", "l"], BACK_HINT];
const INSTRUCTION_HINTS: Hint[] = [SWITCH_HINT, ["Activity", "p"], ...TASK_FOOTER];
const HINTS: Hint[] = [
  SWITCH_HINT,
  SELECT_HINT,
  ["Details", "tui.select.confirm"],
  ["History", "h"],
  ["Instructions", "p"],
  ...TASK_FOOTER,
];
const COMMAND_HINTS: Hint[] = [SWITCH_HINT, SELECT_HINT, ...TASK_FOOTER];
const LIST_HINTS: Hint[] = [
  SELECT_HINT,
  ["Inspect", "tui.select.confirm"],
  ["Run/Session", "tab"],
  ["Filter", "f"],
  SCROLL_HINT,
  ["Settings", "s"],
  BACK_HINT,
];
/** With Pi's default keys, these fit on one line of a 40-column terminal. */
const NARROW_USES = ["Select", "Details", "Inspect", "Back"];
/** A narrower view names only the most important keys. */
const MIN_HINTS_WIDTH = 60;
/** The title, the metadata, the headings of both sections, and the line above the hints. */
const FULL_LAYOUT_ROWS = 5;
/** The layout is compact when the full one could leave the output fewer rows than this. */
const MIN_OUTPUT_ROWS = 5;
/** A view this high says where Escape leads, and has space between its sections. */
const ROOMY_ROWS = 20;
/** The time and the position give way to this much of a longer title. */
const MIN_NAME_WIDTH = 8;
const FILTERS = ["all", "running", "queued", "completed", "failed", "cancelled", "unknown"] as const;
const REPLY_LABELS: Partial<Record<TaskStatus, string>> = {
  completed: "FINAL RESULT",
  failed: "FINAL RESULT",
  unknown: "OUTCOME",
};
const WITHOUT_RESULT: Partial<Record<ToolActivity["state"], string>> = {
  running: "Still running. No result yet.",
  unfinished: "No result was saved.",
};
const NOTICES: Record<ChildHistory["state"], string> = {
  complete: "",
  incomplete: "History incomplete. Some of the activity was not saved or can no longer be read.",
  missing: "History missing. The file with the saved activity cannot be found.",
  expired: "History expired. The saved activity is removed once it has been kept for the configured time.",
};

/**
 * The positions of the rows above the output, which has those from 0 on. The error is just before it, at positions that
 * depend on its length, below the heading at `CALLS_END`. Each call has its own range, so that a row keeps its position
 * as calls come, go and open.
 */
const DETAILS_START = Number.MIN_SAFE_INTEGER;
const CALLS_START = -(2 ** 50);
const CALL_SPAN = 2 ** 24;
const CALLS_END = -(2 ** 40);
const callStart = (number: number) => CALLS_START + number * CALL_SPAN;

export interface InspectorOptions {
  now(): number;
  height: number | (() => number);
  onClose(): void;
  theme?: Colors;
  /** Pi's own, with the shortcuts that the user configured. Without it, Pi's defaults apply. */
  keybindings?: KeybindingsManager;
  /** The IDs of the tasks of the current run. */
  currentRun?(): string[];
  /** Called when the user asks for the settings in the list. */
  onSettings?(): void;
  /** Called when there is more to draw, because the saved history of a task has been read. */
  onChange?(): void;
  activeBatch?(id: string): number[];
  moveTargets?(id: string): number[];
  onMove?(id: string): void;
  onCancel?(id: string): void;
}

export interface Inspector extends Component {
  handleInput(data: string): void;
  update(view: TaskView): void;
  remove(id: string): void;
  /** Goes on with what is saved of a task that the board has dropped. */
  restore(saved: TaskView): void;
  select(id: string): void;
  openList(): void;
}

interface Row {
  row: string;
  start: number;
}

type Call = ToolActivity & { number: number; place: string };

/** From the innermost one, which Escape leaves first. */
type Level = "instructions" | "details" | "history" | "recent";

interface InspectedTask {
  view: TaskView;
  /** The output with its escape sequences. */
  raw: string;
  showsInstructions: boolean;
  showsHistory: boolean;
  /** The numbers of all calls that have been in memory, by their places. */
  numbers: Map<string, number>;
  /** The numbers of the calls whose details are shown. */
  openCalls: Set<number>;
  /** The number of the selected call, unless that is the latest one. */
  selectedCall?: number;
  /** Where the top row of each level starts. A level without an entry follows new output. */
  anchors: Map<Level, number>;
  /** What the child has saved, once it has been read, and only while the task is inspected. */
  history?: ChildHistory;
  /** How far the task was when its history was read. */
  readAt?: string;
  reading?: Promise<ChildHistory>;
  /** Whether the selected call has to come into sight once the history has been read. */
  revealsCall?: boolean;
}

/** The length of the longest end of `previous` that `next` starts with, found in linear time (Knuth–Morris–Pratt). */
function overlap(previous: string, next: string): number {
  const fallbacks = new Uint32Array(next.length);
  const extend = (length: number, char: string) => {
    while (length > 0 && next[length] !== char) length = fallbacks[length - 1]!;
    return next[length] === char ? length + 1 : 0;
  };
  for (let index = 1; index < next.length; index++) {
    fallbacks[index] = extend(fallbacks[index - 1]!, next[index]!);
  }
  let length = 0;
  for (let index = 0; index < previous.length; index++) length = extend(length, previous[index]!);
  return length;
}

/** Output is dropped from the front as it grows, which moves the text the user is reading. */
function moveAnchors({ anchors, raw: previousRaw, view }: InspectedTask, raw: string, output: string) {
  if (raw.startsWith(previousRaw)) return;
  let dropped: number | undefined;
  for (const [level, anchor] of anchors) {
    if (level === "instructions" || anchor < 0) continue;
    // Matched with the escape sequences still in place, because a cut inside one leaves its rest behind as text.
    dropped ??= view.output.length - stripTerminalSequences(raw.slice(0, overlap(previousRaw, raw))).length;
    if (anchor >= dropped) anchors.set(level, anchor - dropped);
    else if (!output.startsWith(view.output.slice(0, anchor))) anchors.set(level, 0);
  }
}

/** The positions of the rows count from the end of the lead. */
function wrapBody(lead: string, content: string, width: number): Row[] {
  let lineStart = -lead.length;
  return (lead + content).split("\n").flatMap((line) => {
    // One space for each control character, because an anchor is a position in the output.
    const text = line.replace(/\p{Cc}/gu, " ");
    let end = 0;
    const rows = wrapTextWithAnsi(text, width).map((row) => {
      const start = text.indexOf(row, end);
      end = start + row.length;
      return { row, start: lineStart + start };
    });
    lineStart += line.length + 1;
    return rows;
  });
}

// Pi's word wrapping drops spaces at a wrap, which can change a quoted shell argument.
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
function wrapCommand(command: string, width: number): string[] {
  const rows: string[] = [];
  for (const line of commandText(command).split("\n")) {
    let row = "";
    let used = 0;
    for (const { segment } of graphemes.segment(line)) {
      const cells = visibleWidth(segment);
      if (row && used + cells > width) {
        rows.push(row);
        row = "";
        used = 0;
      }
      row += segment;
      used += cells;
    }
    rows.push(row);
  }
  return rows;
}

const isLive = ({ status }: TaskView) => status === "queued" || status === "running";
const progressOf = (view: TaskView) => `${view.status} ${countCalls(view)}`;
const hasUnreadHistory = ({ view, readAt }: InspectedTask) => !!view.history && readAt !== progressOf(view);
/** Pi saves the results of calls that ran at once, with the calls that they made, only after the last one has ended. */
const awaitsSavedResults = ({ view, history }: InspectedTask) =>
  isLive(view) &&
  !view.tools.some(({ state }) => state === "running") &&
  !!history?.calls.some(({ state, place }) => state === "unfinished" && !place?.includes("/"));

const numbered = (tools: ToolActivity[]): Call[] =>
  tools.map((tool, index) => {
    const { number = index + 1, place = String(number) } = tool;
    return { ...tool, number, place };
  });

/**
 * The saved calls with the numbers that they had in memory. The rest get, in the saved order, the numbers in between.
 * The saved order alone does not tell the numbers, because tools that ran at once can have made calls in turns.
 */
function savedCalls({ history, numbers }: InspectedTask): Call[] {
  const taken = new Set(numbers.values());
  let last = 0;
  return numbered(history?.calls ?? []).map((call) => {
    const known = numbers.get(call.place);
    if (known !== undefined) return { ...call, number: known };
    do last++;
    while (taken.has(last));
    return { ...call, number: last };
  });
}

/** The calls in memory, with the times that Pi saved for them, and the other ones that the child has saved. */
function availableCalls(task: InspectedTask): Call[] {
  const { view } = task;
  // A child can save a call before its start is known here.
  const saved = savedCalls(task).filter(({ number }) => !isLive(view) || number <= countCalls(view));
  const calls = new Map(saved.map((call) => [call.number, call]));
  for (const call of numbered(view.tools)) {
    const { durationMs } = calls.get(call.number) ?? {};
    calls.set(call.number, { ...call, ...(durationMs !== undefined && { durationMs }) });
  }
  return [...calls.values()].sort((a, b) => a.number - b.number);
}

function levelOf(task: InspectedTask): Level {
  if (task.showsInstructions) return "instructions";
  if (availableCalls(task).some(({ number }) => task.openCalls.has(number))) return "details";
  return task.showsHistory ? "history" : "recent";
}

function shownCalls(task: InspectedTask): Call[] {
  const { showsHistory, openCalls } = task;
  const calls = availableCalls(task);
  return showsHistory
    ? calls
    : calls.filter(({ number }, index) => index >= calls.length - RECENT_CALLS || openCalls.has(number));
}

/** The calls before the recent ones can go out of view while one of them is selected. */
function selectedIndex(calls: Call[], { selectedCall = Infinity }: InspectedTask): number {
  return Math.max(
    0,
    calls.findLastIndex(({ number }) => number <= selectedCall),
  );
}

/** Text that belongs to the calls, from the given position on. */
function indentRows(text: string, first: number, width: number, theme: Colors): Row[] {
  const indent = `     ${theme.fg("borderMuted", "│")} `;
  const rows = wrapBody("", stripTerminalSequences(text), Math.max(1, width - visibleWidth(indent)));
  return rows.map(({ row, start }) => ({ row: indent + row, start: first + start }));
}

function callDetails({ args, result, state, number }: Call, width: number, theme: Colors): Row[] {
  const outcome = result || WITHOUT_RESULT[state];
  const sections = [
    ...(args ? [`Arguments\n${args}`] : []),
    ...(outcome ? [`${state === "failed" ? "Error" : "Result"}\n${outcome}`] : []),
  ];
  return indentRows(sections.join("\n") || "No arguments or result", callStart(number) + 1, width, theme);
}

/** What the child said between its calls. */
function messageRows(task: InspectedTask, width: number, theme: Colors): Row[] {
  const { messages = [], reply } = task.history ?? {};
  // The reply has a section of its own, which tells what the parent received, unless that is unknown.
  const shown = reply && task.view.status === "unknown" ? [...messages, reply] : messages;
  let last = 0;
  const lastNumbers = [0, ...savedCalls(task).map(({ number }) => (last = Math.max(last, number)))];
  const texts = new Map<number, string>();
  for (const { text, after } of shown) {
    const number = lastNumbers[after]!;
    const previous = texts.get(number);
    texts.set(number, `${previous ? `${previous}\n\n` : "Agent message\n"}${text}`);
  }
  return [...texts].flatMap(([number, text]) => indentRows(text, callStart(number) + CALL_SPAN / 2, width, theme));
}

function commandMeta({ cwd, timeoutMs }: TaskView, width: number) {
  const timeout = timeoutMs === undefined ? "" : `Timeout ${formatTimeout(timeoutMs)}`;
  if (!cwd) return [timeout];
  const path = printable(shortPath(cwd)).replace(/[\r\n]/g, " ");
  const room = Math.max(1, width - (timeout ? timeout.length + 3 : 0));
  const length = visibleWidth(path);
  return [length <= room ? path : `…${sliceByColumn(path, length - room + 1, room - 1, true)}`, timeout];
}

function flow(items: string[], width: number, separator: string): string[] {
  const lines: string[] = [];
  for (const item of items) {
    const joined = [...lines.slice(-1), item].join(separator);
    if (lines.length > 0 && visibleWidth(joined) <= width) lines[lines.length - 1] = joined;
    else lines.push(item);
  }
  return lines;
}

export function createInspector({
  now,
  height,
  onClose,
  theme = NO_COLORS,
  keybindings = new KeybindingsManager(TUI_KEYBINDINGS),
  currentRun = () => [],
  onSettings,
  onChange,
  activeBatch,
  moveTargets,
  onMove,
  onCancel,
}: InspectorOptions): Inspector {
  const tasks = new Map<string, InspectedTask>();
  /** In both the list and the inspector. */
  let selected: string | undefined;
  let lastWidth = 80;
  let showsList = false;
  let cameFromList = false;
  let scope: "run" | "session" = currentRun().length > 0 ? "run" : "session";
  let filter: (typeof FILTERS)[number] = "all";
  let listTop = 0;
  /** Not after the page keys, which move the list alone. */
  let listFollowsSelection = true;
  let confirming: { id: string; title: string; batch: boolean } | undefined;

  const accent = (text: string) => theme.fg("accent", text);
  const muted = (text: string) => theme.fg("muted", text);
  const marker = (isSelected: boolean) => (isSelected ? accent("› ") : "  ");
  const highlight = (row: string, isSelected: boolean) => (isSelected ? theme.bg("selectedBg", row) : row);
  const newestFirst = () => [...tasks.values()].reverse();

  /** The user can configure one of the view's own keys for something else, which then wins. */
  const matchesOwn = (data: string, key: OwnKey) =>
    (matchesKey(data, key) || (key.length === 1 && matchesKey(data, `shift+${key}`))) &&
    !SELECT_ACTIONS.some((action) => keybindings.matches(data, action));

  function keyNames(shortcut: SelectAction | OwnKey): string[] {
    const configured = SELECT_ACTIONS.find((action) => action === shortcut);
    if (configured) return keybindings.getKeys(configured).map(nameKey);
    const isTaken = SELECT_ACTIONS.some((action) => keybindings.getKeys(action).some((key) => key === shortcut));
    return isTaken ? [] : [capitalize(nameKey(shortcut))];
  }

  /** Leaves out what has no key. A brief hint names only the first of several keys. */
  function drawHints(hints: Hint[], width: number, isBrief: boolean): string[] {
    const drawn = hints.flatMap(([use, ...shortcuts]) => {
      const names = shortcuts.map(keyNames);
      const count = isBrief ? 1 : Math.max(...names.map(({ length }) => length));
      const keys = Array.from({ length: count }, (_, index) => {
        const together = names.flatMap((name) => name[index] ?? []).join("/");
        return together === "↑/↓" ? "↑↓" : together;
      });
      const joined = keys.join(shortcuts.length > 1 ? " / " : "/");
      return joined ? [accent(joined) + muted(` ${use}`)] : [];
    });
    return flow(drawn, width, muted(" · "));
  }

  function chooseLayout(width: number, navigation: Hint[], view?: TaskView) {
    const rows = typeof height === "number" ? height : height();
    const { hints: actions, batch } = controls(view);
    const hints = [...actions, ...navigation];
    const [full, brief] = [false, true].map((isBrief) => drawHints(hints, width, isBrief)) as [string[], string[]];
    const allHints = full.length > brief.length ? brief : full;
    // Not the current header's length: the layout would flip as metadata appears.
    const compact = rows < FULL_LAYOUT_ROWS + MIN_OUTPUT_ROWS + allHints.length;
    const isNarrowHint = ([use, key]: Hint) => NARROW_USES.includes(use) || key === "x" || key === "b";
    const narrowHints = hints.filter(isNarrowHint);
    const inOneRow = drawHints([...narrowHints, ...hints.filter((hint) => !isNarrowHint(hint))], width, true);
    const fewHints = compact && inOneRow.length === 1 ? inOneRow : drawHints(narrowHints, width, true);
    const shown = compact || width < MIN_HINTS_WIDTH ? fewHints : allHints;
    const last = shown.at(-1) ?? "";
    const numbers = batch.length > 1 ? wrapTextWithAnsi(`Batch ${batch.map((id) => `#${id}`).join(", ")}`, width) : [];
    const scope = numbers.slice(0, Math.max(0, rows - shown.length - FULL_LAYOUT_ROWS)).map(muted);
    return {
      rows,
      compact,
      gap: rows >= ROOMY_ROWS ? [""] : [],
      footer: compact
        ? [...scope, ...shown]
        : [
            rule(width, theme),
            ...scope,
            ...shown.slice(0, -1),
            ...(!onMove && !onCancel ? [spread(last, muted("Read-only"), width) ?? last] : [last]),
          ],
    };
  }

  /** The name opposite the first of the texts that leaves enough room for it. */
  function drawTitle(name: string, texts: string[], width: number) {
    const roomNextTo = (text: string) => width - visibleWidth(text) - 2;
    const least = Math.min(MIN_NAME_WIDTH, visibleWidth(name));
    const right = texts.find((text) => roomNextTo(text) >= least) ?? texts.at(-1)!;
    const shown = cutText(name, roomNextTo(right));
    return { line: padText(theme.bold(shown), width - visibleWidth(right)) + right, right, isCut: shown !== name };
  }

  function drawHeading(label: string, width: number, { count = "", note = "" } = {}): string | undefined {
    const left = `${accent(label)} ${count && `${muted(count)} `}`;
    const right = note && ` ${note}`;
    const room = width - visibleWidth(left) - visibleWidth(right);
    return room > 0 ? left + rule(room, theme) + right : undefined;
  }

  function activityHeading(task: InspectedTask, shown: number, width: number): string[] {
    const { view, showsHistory } = task;
    const available = availableCalls(task).length;
    const total = Math.max(countCalls(view), available);
    const unavailable = hasUnreadHistory(task) ? 0 : total - available;
    const earlier = total - unavailable - shown;
    const toggles = showsHistory
      ? ["Show recent only ▴", "Recent ▴"]
      : earlier > 0
        ? [`Show ${earlier} earlier ▾`, `${earlier} earlier ▾`]
        : [""];
    const notes = toggles.map((toggle) =>
      [unavailable > 0 && `${unavailable} unavailable`, toggle && [...keyNames("h"), toggle].join(" ")]
        .filter(Boolean)
        .join(" · "),
    );
    const label = showsHistory ? "ACTIVITY LOG" : "RECENT ACTIVITY";
    const count = total > 0 ? `${shown} of ${total}` : "";
    const heading = notes.map((note) => drawHeading(label, width, { count, note: note && accent(note) })).find(Boolean);
    if (heading) return [heading];
    const shortNote = notes.at(-1)!;
    const labelOnly = drawHeading(label, width, { count });
    return [
      ...(labelOnly ? [labelOnly] : flow([accent(label), muted(count)], width, " ")),
      ...(shortNote ? wrapTextWithAnsi(shortNote, width).map(accent) : []),
    ];
  }

  function controls(view: TaskView | undefined) {
    const hints: Hint[] = [];
    if (!view || !isLive(view)) return { hints, batch: [] };
    const targets = moveTargets?.(view.id) ?? [];
    if (targets.length && onMove) {
      hints.push([targets.length === 1 ? `Background #${view.id}` : `Background batch (${targets.length})`, "b"]);
    }
    if (onCancel && !view.isRestored) hints.push([`Cancel #${view.id}`, "x"]);
    return { hints, batch: targets.length ? targets : (activeBatch?.(view.id) ?? []) };
  }

  function layoutTask(task: InspectedTask, width: number) {
    const { view, anchors } = task;
    const command = view.kind === "shell";
    const hints = command ? COMMAND_HINTS : task.showsInstructions ? INSTRUCTION_HINTS : HINTS;
    const { rows, compact, gap, footer } = chooseLayout(width, hints, view);
    const { id, agent, title, error, output, status } = view;
    const place = `${newestFirst().indexOf(task) + 1} of ${tasks.size}`;
    const symbol = drawStatus(view, theme);
    const time = elapsedTime(view, now());
    const withTime = symbol + (time && ` · ${time}`);
    const number = muted(` · #${id}`);
    const name = printable(title || agent);
    const titleLine = drawTitle(
      name,
      compact ? [withTime + muted(` · ${place}`) + number, withTime + number, symbol + number] : [withTime, symbol],
      width,
    );
    // The place changes as tasks come and go, unlike the number, which the list shows in the same way. A compact title
    // always has the number, and the place if there is room.
    const position = `Task ${place}${compact ? "" : ` · #${id}`}`;
    const isInTitle = compact && titleLine.right.includes(place);
    const origin = accent(cameFromList ? "← Task list" : "← Conversation");
    const progress = view.mode
      ? `${command ? "Command" : "Crew member"} · ${capitalize(view.mode)}`
      : `${isLive(view) ? "Live" : status === "unknown" ? "Unknown" : "Finished"} · Read-only`;
    const nav = gap.length > 0 ? [spread(origin, muted(progress), width) ?? origin, rule(width, theme)] : [];
    // A long model identifier takes further rows, as long as some output stays in sight. The rest scrolls with it.
    const metaRows = compact ? 0 : Math.max(1, rows - footer.length - nav.length - 3);
    const meta = command
      ? commandMeta(view, width - (isInTitle ? 0 : visibleWidth(position) + 2))
      : [title && agent, view.model, formatThinkingLevel(view), formatUsage(view.usage)];
    const metaParts = meta.flatMap((part) => (part ? [printable(part)] : []));
    const wrapped = flow(metaParts, width, " · ").flatMap((line) => wrapTextWithAnsi(line, width));
    const lastWithPosition = spread(wrapped.at(-1) ?? "", position, width);
    const withPosition = lastWithPosition
      ? [...wrapped.slice(0, -1), lastWithPosition]
      : [...wrapped, position.padStart(width)];
    const fits = compact || withPosition.length <= metaRows;
    const metaLines = isInTitle ? wrapped : fits ? withPosition : [position, ...wrapped];
    const header = [...nav, titleLine.line, ...metaLines.slice(0, metaRows).map(muted)];
    const details = [
      ...(!command && titleLine.isCut ? wrapTextWithAnsi(`${title ? "Title" : "Agent"}: ${name}`, width) : []),
      ...metaLines.slice(metaRows).map(muted),
    ].map((row, index) => ({ row, start: DETAILS_START + index }));

    const level = levelOf(task);
    const calls = shownCalls(task);
    const selectedRow = selectedIndex(calls, task);
    const messages = task.showsHistory ? messageRows(task, width, theme) : [];
    // A child that is still running has not saved everything yet.
    const notice = task.history && !isLive(view) && !hasUnreadHistory(task) ? NOTICES[task.history.state] : "";
    const noticeRows = notice ? wrapTextWithAnsi(notice, width).map((row) => theme.fg("warning", row)) : [];
    const hasActivity = countCalls(view) + calls.length + messages.length + noticeRows.length > 0;
    const callsHeading = hasActivity ? [...gap, ...activityHeading(task, calls.length, width), ...noticeRows] : [];
    const numberWidth = String(calls.at(-1)?.number).length;
    const callRows = calls.map((call, index) => {
      const number = muted(`${String(call.number).padStart(numberWidth)}.`);
      const lead = `${marker(index === selectedRow)}${number} ${accent(task.openCalls.has(call.number) ? "▾" : "▸")} `;
      const row = padText(lead + toolLine(call, width - visibleWidth(lead), theme, now()), width);
      return { row: highlight(row, index === selectedRow), start: callStart(call.number) };
    });

    const lead = error ? stripTerminalSequences(`Error: ${error}`) + (output ? "\n\n" : "") : "";
    const reply = lead || output ? wrapBody(lead, output, width) : [];
    const replyLabel = command ? "OUTPUT" : (REPLY_LABELS[status] ?? "LATEST AGENT MESSAGE");
    const headingOf = (label: string, note = "") => [...gap, drawHeading(label, width, { note }) ?? accent(label)];
    const info = view.commandOutput;
    const unavailable = info === "unverified" || (info?.missing && !output);
    const outputNotice =
      info === "unverified"
        ? "Command output is unavailable because its completion could not be verified."
        : info && (unavailable ? "Command output is unavailable." : commandOutputNotice(info));
    const commandLine = command
      ? wrapCommand(view.task, width - 2).map((line, index) => (index ? "  " : accent("$ ")) + theme.bold(line))
      : [];
    const replyHeading =
      command || reply.length || outputNotice
        ? [
            ...commandLine,
            ...headingOf(replyLabel, command ? muted(unavailable ? "Unavailable" : "Latest output") : ""),
            ...(outputNotice ? wrapTextWithAnsi(outputNotice, width).map(muted) : []),
          ]
        : [];

    // The recent calls stay above the output if there is room for both. All other rows scroll with it.
    const room = rows - header.length - footer.length;
    const outputRows = Math.min(MIN_OUTPUT_ROWS, details.length + reply.length);
    const roomForCalls = room - callsHeading.length - replyHeading.length - outputRows;
    const pinnedRows = Math.min(calls.length, roomForCalls);
    // A call that still ran when its task ended counts, but has no row.
    const isPinned = !compact && level === "recent" && pinnedRows >= Math.min(1, calls.length);
    const firstPinned = Math.min(Math.max(0, selectedRow - pinnedRows + 1), calls.length - pinnedRows);
    const pinnedCalls =
      isPinned && callsHeading.length > 0
        ? [...callsHeading, ...callRows.slice(firstPinned, firstPinned + pinnedRows).map(({ row }) => row)]
        : [];
    const activity =
      isPinned || level === "instructions" || callsHeading.length === 0
        ? []
        : [
            ...callsHeading.map((row, index) => ({ row, start: CALLS_START + index })),
            ...callRows
              .flatMap((row, index) => {
                const call = calls[index]!;
                return task.openCalls.has(call.number) ? [row, ...callDetails(call, width, theme)] : [row];
              })
              .concat(messages)
              .sort((a, b) => a.start - b.start),
          ];

    const content = level === "instructions" ? wrapBody("", stripTerminalSequences(view.task), width) : reply;
    const heading =
      level === "instructions"
        ? headingOf("ORIGINAL INSTRUCTIONS")
        : waitingForSlot(view)
          ? [
              ...gap,
              ...wrapTextWithAnsi("Waiting for a crew member slot.", width).map((line) => theme.fg("warning", line)),
              ...wrapTextWithAnsi("Commands do not count toward this limit.", width).map(muted),
            ]
          : replyHeading;
    const isHeadingPinned =
      !compact && details.length + activity.length === 0 && (!command || heading.length + MIN_OUTPUT_ROWS <= room);
    const pinned = [...pinnedCalls, ...(isHeadingPinned ? heading : [])];
    const body = [
      ...details,
      ...activity,
      ...(isHeadingPinned ? [] : heading.map((row, index) => ({ row, start: CALLS_END + index }))),
      ...content,
    ];
    const visible = Math.max(0, room - pinned.length);
    const bottom = Math.max(0, body.length - visible);
    const anchor = anchors.get(level);
    const anchored = anchor === undefined ? bottom : body.findLastIndex(({ start }) => start <= anchor);
    const top = Math.min(bottom, Math.max(0, anchored));
    return { rows, footer, header: [...header, ...pinned], body, visible, top, bottom, level };
  }

  const inScope = (listScope: typeof scope) => {
    const run = currentRun();
    return newestFirst().filter(({ view }) => listScope === "session" || run.includes(view.id));
  };
  const matchesFilter = ({ view }: InspectedTask) => filter === "all" || view.status === filter;
  const listedTasks = () =>
    inScope(scope)
      .filter(matchesFilter)
      .map(({ view }) => view);

  const drawChip = (label: string, isSelected: boolean, padding = " ") =>
    isSelected ? highlight(theme.fg("text", theme.bold(`[${label}]`)), true) : muted(padding + label + padding);

  function listHeader(width: number): string[] {
    const tabs = [
      drawChip(`Current run · ${inScope("run").length}`, scope === "run", ""),
      drawChip(`Session · ${tasks.size}`, scope === "session", ""),
    ];
    const name = brand(theme);
    const back = accent("← Conversation");
    const origin = padText(back, Math.floor((width - visibleWidth(name)) / 2));
    const statuses = inScope(scope).map(({ view }) => view.status);
    const chips = FILTERS.flatMap((status) => {
      const count = status === "all" ? statuses.length : statuses.filter((counted) => counted === status).length;
      const isShown = count > 0 || status === "all" || status === filter;
      return isShown ? [drawChip(`${capitalize(status)} ${count}`, status === filter)] : [];
    });
    const heading = spread(origin + name, tabs.join(" "), width) ?? spread(back, [name, ...tabs].join(" "), width);
    return [
      ...(heading ? [heading] : flow([back, name, ...tabs], width, " ")),
      rule(width, theme),
      ...flow(chips, width, " "),
    ];
  }

  function layoutList(width: number) {
    const hints = LIST_HINTS.filter(([use]) => onSettings || use !== "Settings");
    const listed = listedTasks();
    const index = Math.max(
      0,
      listed.findIndex(({ id }) => id === selected),
    );
    // A newer task would otherwise take over the highlight from the one that replaced a task no longer listed.
    selected = listed[index]?.id ?? selected;
    const { rows, compact, gap, footer } = chooseLayout(width, hints, listed[index]);
    const place = `${Math.min(index + 1, listed.length)} of ${listed.length}`;
    const earlier = tasks.size - inScope("run").length;
    const order = muted(`${place} · Newest first`);
    const range = muted(scope === "run" ? "This run only" : `Includes ${earlier} from earlier runs`);
    const shownScope = muted(`${scope === "run" ? "Current run" : "Session"} · ${capitalize(filter)}`);
    const header = compact
      ? [spread(`${brand(theme)}  ${shownScope}`, muted(place), width) ?? shownScope]
      : [...listHeader(width), ...gap];
    const below = compact ? footer : [...gap, spread(order, range, width) ?? order, ...footer];

    const numberWidth = Math.max(0, ...listed.map(({ id }) => id.length)) + 1;
    const lead = 2 + numberWidth + 2;
    const columns = fitColumns(listed, { width: width - lead, now: now(), isShort: compact });
    const visible = Math.max(0, Math.floor((rows - header.length - below.length) / columns.length));
    if (listFollowsSelection) listTop = Math.min(index, Math.max(listTop, index - visible + 1));
    listTop = Math.min(listTop, Math.max(0, listed.length - visible));
    const body = listed.slice(listTop, listTop + visible).flatMap((view, row) => {
      const isSelected = listTop + row === index;
      const number = marker(isSelected) + muted(`#${view.id}`.padEnd(numberWidth + 2));
      return drawTask(view, columns, { now: now(), theme }).map((line, part) =>
        highlight((part === 0 ? number : " ".repeat(lead)) + line, isSelected),
      );
    });
    return { rows, footer: below, header, body, visible, listed, index };
  }

  /** The saved history can be removed or change while the task is out of sight, so it is read again after that. */
  function releaseHistory() {
    const task = selected === undefined ? undefined : tasks.get(selected);
    delete task?.history;
    delete task?.readAt;
    delete task?.reading;
  }

  function selectTask(id: string | undefined) {
    if (id === undefined) return;
    if (id !== selected) releaseHistory();
    selected = id;
    listFollowsSelection = true;
  }

  function switchTask(step: number) {
    const ids = newestFirst().map(({ view }) => view.id);
    const index = selected === undefined ? 0 : ids.indexOf(selected);
    selectTask(ids[Math.min(ids.length - 1, Math.max(0, index + step))]);
  }

  /** Widens the list as far as the selected task needs. */
  function showList() {
    releaseHistory();
    showsList = true;
    const task = selected === undefined ? undefined : tasks.get(selected);
    if (!task || (inScope(scope).includes(task) && matchesFilter(task))) return;
    filter = "all";
    if (!inScope(scope).includes(task)) scope = "session";
  }

  function leaveLevel(task: InspectedTask, level: Level) {
    task.anchors.delete(level);
    if (level === "instructions") task.showsInstructions = false;
    else if (level === "details") task.openCalls.clear();
    else if (level === "history") task.showsHistory = false;
  }

  /** Scrolls no further than it takes to see the selected call, and above the first one the counts. */
  function revealCall(task: InspectedTask) {
    // Escape leads from the details to the full history, where the call has to be in sight too.
    if (task.showsHistory && task.openCalls.size > 0) revealCall({ ...task, openCalls: new Set() });
    const { body, top, visible, level } = layoutTask(task, lastWidth);
    const calls = shownCalls(task);
    const selectedRow = selectedIndex(calls, task);
    const call = calls[selectedRow];
    if (!call) return;
    const last = body.findIndex(({ start }) => start === callStart(call.number));
    if (last === -1) return;
    const first = selectedRow === 0 ? body.findIndex(({ start }) => start === CALLS_START) : last;
    // A very short view has no row for the calls.
    const next = Math.max(Math.min(top, first), last - Math.max(1, visible) + 1);
    if (next !== top) task.anchors.set(level, body[next]!.start);
  }

  function toggleDetails(task: InspectedTask) {
    const calls = shownCalls(task);
    const { number } = calls[selectedIndex(calls, task)]!;
    task.selectedCall = number;
    if (task.openCalls.delete(number)) {
      if (levelOf(task) !== "details") task.anchors.delete("details");
    } else {
      task.openCalls.add(number);
      task.anchors.set("details", callStart(number));
    }
  }

  function toggleHistory(task: InspectedTask) {
    if (task.showsHistory) return leaveLevel(task, "history");
    task.showsHistory = true;
    task.anchors.set("history", -Infinity);
    task.revealsCall = !task.history;
    revealCall(task);
  }

  /** Reads what the child has saved once that is needed, and again once the task has moved on. */
  function refreshHistory(task: InspectedTask) {
    const { view, showsHistory } = task;
    if (!view.history || task.reading || !hasUnreadHistory(task) || (isLive(view) && !showsHistory)) return;
    const reading = readTaskHistory({ ...view, history: view.history });
    task.reading = reading;
    void reading.then((history) => {
      if (task.reading !== reading) return;
      delete task.reading;
      Object.assign(task, { history, readAt: progressOf(view) });
      if (task.revealsCall && task.showsHistory) revealCall(task);
      task.revealsCall = false;
      onChange?.();
    });
  }

  const pageStep = (data: string) =>
    keybindings.matches(data, "tui.select.pageUp") ? -1 : keybindings.matches(data, "tui.select.pageDown") ? 1 : 0;

  function handleListInput(data: string) {
    const { visible, listed, index } = layoutList(lastWidth);
    const page = Math.max(1, visible - 1);
    const pages = pageStep(data);
    if (keybindings.matches(data, "tui.select.cancel")) onClose();
    else if (keybindings.matches(data, "tui.select.up")) selectTask(listed[Math.max(0, index - 1)]?.id);
    else if (keybindings.matches(data, "tui.select.down")) {
      selectTask(listed[Math.min(listed.length - 1, index + 1)]?.id);
    } else if (keybindings.matches(data, "tui.select.confirm") && listed.length > 0) {
      showsList = false;
      cameFromList = true;
    } else if (pages !== 0) {
      listFollowsSelection = false;
      listTop = Math.min(Math.max(0, listed.length - visible), Math.max(0, listTop + pages * page));
    } else if (matchesOwn(data, "tab")) {
      scope = scope === "run" ? "session" : "run";
      listFollowsSelection = true;
    } else if (matchesOwn(data, "f")) {
      const hasUnknown = [...tasks.values()].some(({ view }) => view.status === "unknown");
      const filters = FILTERS.filter((status) => status !== "unknown" || hasUnknown);
      filter = filters[(filters.indexOf(filter) + 1) % filters.length]!;
      listFollowsSelection = true;
    } else if (matchesOwn(data, "s")) onSettings?.();
  }

  function handleTaskInput(data: string) {
    const task = selected === undefined ? undefined : tasks.get(selected);
    const level = task ? levelOf(task) : "recent";
    if (keybindings.matches(data, "tui.select.cancel")) {
      if (task && level !== "recent") leaveLevel(task, level);
      else if (cameFromList) showList();
      else onClose();
      return;
    }
    if (matchesOwn(data, "l")) return showList();
    if (matchesOwn(data, "left")) return switchTask(-1);
    if (matchesOwn(data, "right")) return switchTask(1);
    if (!task) return;
    if (task.view.kind !== "shell" && matchesOwn(data, "p")) {
      if (level === "instructions") return leaveLevel(task, level);
      task.showsInstructions = true;
      task.anchors.set("instructions", CALLS_END);
      return;
    }
    const pages = pageStep(data);
    if (pages !== 0) {
      const { body, visible, top, bottom } = layoutTask(task, lastWidth);
      const page = Math.max(1, visible - 1);
      const next = Math.min(bottom, Math.max(0, top + pages * page));
      if (body[next] && (next < bottom || level === "instructions")) task.anchors.set(level, body[next].start);
      else task.anchors.delete(level);
      return;
    }

    const calls = shownCalls(task);
    if (level === "instructions") return;
    if (matchesOwn(data, "h") && (calls.length > 0 || task.view.history)) return toggleHistory(task);
    if (calls.length === 0) return;
    if (keybindings.matches(data, "tui.select.confirm")) return toggleDetails(task);
    const step = keybindings.matches(data, "tui.select.up") ? -1 : keybindings.matches(data, "tui.select.down") ? 1 : 0;
    if (step === 0) return;
    const next = Math.min(calls.length - 1, Math.max(0, selectedIndex(calls, task) + step));
    task.selectedCall = calls[next]!.number;
    revealCall(task);
  }

  function renderTask(width: number) {
    const task = selected === undefined ? undefined : tasks.get(selected);
    if (!task) {
      const { rows, footer } = chooseLayout(width, HINTS);
      return { rows, footer, header: ["No crew tasks yet."], body: [] };
    }
    refreshHistory(task);
    const { rows, footer, header, body, visible, top, bottom, level } = layoutTask(task, width);
    // A resize can bring the end into view without a key press. So can calls that are missing until they have been read.
    if (level === "recent" && top === bottom && !task.reading) task.anchors.delete(level);
    return { rows, footer, header, body: body.slice(top, top + visible).map(({ row }) => row) };
  }

  function renderList(width: number) {
    const { listed, body, ...layout } = layoutList(width);
    return { ...layout, body: listed.length === 0 ? ["No tasks to list here."] : body };
  }

  return {
    update(view) {
      const raw = view.output.slice(-MAX_OUTPUT_CHARS);
      const output = stripTerminalSequences(raw);
      const task = tasks.get(view.id);
      if (task) {
        moveAnchors(task, raw, output);
        Object.assign(task, { raw, view: { ...view, output } });
        if (awaitsSavedResults(task)) delete task.readAt;
      } else {
        tasks.set(view.id, {
          view: { ...view, output },
          raw,
          showsInstructions: false,
          showsHistory: false,
          numbers: new Map(),
          openCalls: new Set(),
          anchors: new Map(),
        });
      }
      const { numbers } = tasks.get(view.id)!;
      for (const { place, number } of numbered(view.tools)) numbers.set(place, number);
      selected ??= view.id;
    },

    remove(id) {
      const index = newestFirst().findIndex(({ view }) => view.id === id);
      tasks.delete(id);
      if (selected === id) selected = newestFirst()[Math.min(index, tasks.size - 1)]?.view.id;
    },

    restore(saved) {
      const { tools, toolCount = tools.length } = tasks.get(saved.id)?.view ?? saved;
      this.update({ ...saved, tools, toolCount });
      // Only the selected task keeps its calls in memory, so that nothing moves while it is inspected.
      for (const { view } of tasks.values()) {
        if (view.isRestored && view.id !== selected) view.tools = [];
      }
    },

    select(id) {
      if (tasks.has(id)) selectTask(id);
    },

    openList() {
      selectTask(listedTasks()[0]?.id);
      showList();
    },

    render(width) {
      lastWidth = width;
      const { rows, footer, header, body } = showsList ? renderList(width) : renderTask(width);
      const confirmation = confirming
        ? [
            theme.fg(
              "warning",
              theme.bold(`Cancel #${confirming.id} — ${cutText(confirming.title, width - confirming.id.length - 13)}?`),
            ),
            muted(confirming.batch ? "The rest of the batch will keep working." : "Any partial output will be kept."),
            ...drawHints(
              [
                [`Cancel #${confirming.id}`, "y"],
                ["Keep running", "n", "tui.select.cancel"],
              ],
              width,
              true,
            ),
          ]
        : [];
      const keys = confirming ? confirmation : footer;
      const room = Math.max(0, rows - keys.length);
      const padding = Array<string>(Math.max(0, room - header.length - body.length)).fill("");
      // A very short view loses header lines rather than the key hints.
      const lines = [...[...header, ...body, ...padding].slice(0, room), ...keys].slice(-rows);
      // Other widgets or footer lines can leave fullscreen less room than `rows`. It clips around the cursor
      // marker, so marking the last hint keeps the hints on screen.
      return lines.map((line, index) => {
        const shown = truncateToWidth(line, width, "");
        return index === lines.length - 1 ? shown + CURSOR_MARKER : shown;
      });
    },

    handleInput(data) {
      if (confirming) {
        const { id } = confirming;
        if (matchesOwn(data, "y")) {
          confirming = undefined;
          const task = tasks.get(id);
          if (task && isLive(task.view)) onCancel?.(id);
        } else if (matchesOwn(data, "n") || keybindings.matches(data, "tui.select.cancel")) confirming = undefined;
        return;
      }
      if (showsList) layoutList(lastWidth);
      const view = selected === undefined ? undefined : tasks.get(selected)?.view;
      if (view && (!showsList || listedTasks().some(({ id }) => id === view.id))) {
        const { hints, batch } = controls(view);
        if (matchesOwn(data, "b") && hints.some(([, key]) => key === "b")) return onMove?.(view.id);
        if (matchesOwn(data, "x") && hints.some(([, key]) => key === "x")) {
          confirming = { id: view.id, title: printable(view.title || view.agent), batch: batch.length > 1 };
          return;
        }
      }
      if (showsList) handleListInput(data);
      else handleTaskInput(data);
    },

    invalidate() {},
  };
}
