import {
  CURSOR_MARKER,
  KeybindingsManager,
  matchesKey,
  stripTerminalSequences,
  truncateToWidth,
  TUI_KEYBINDINGS,
  visibleWidth,
  wrapTextWithAnsi,
  type Component,
} from "@earendil-works/pi-tui";
import {
  brand,
  capitalize,
  countCalls,
  cutText,
  drawStatus,
  drawTask,
  elapsedTime,
  fitColumns,
  formatThinkingLevel,
  formatUsage,
  NO_COLORS,
  padText,
  printable,
  rule,
  spread,
  toolLine,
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
type OwnKey = "left" | "right" | "tab" | "f" | "h" | "l" | "p";
type Hint = [use: string, ...shortcuts: (SelectAction | OwnKey)[]];
const SELECT_HINT: Hint = ["Select", "tui.select.up", "tui.select.down"];
const SCROLL_HINT: Hint = ["Scroll", "tui.select.pageUp", "tui.select.pageDown"];
const BACK_HINT: Hint = ["Back", "tui.select.cancel"];
const HINTS: Hint[] = [
  ["Switch task", "left", "right"],
  SELECT_HINT,
  ["Details", "tui.select.confirm"],
  ["History", "h"],
  ["Instructions", "p"],
  SCROLL_HINT,
  ["List", "l"],
  BACK_HINT,
];
const LIST_HINTS: Hint[] = [
  SELECT_HINT,
  ["Inspect", "tui.select.confirm"],
  ["Run/Session", "tab"],
  ["Filter", "f"],
  SCROLL_HINT,
  BACK_HINT,
];
/** With Pi's default keys, these fit on one line of a 40-column terminal. */
const NARROW_USES = ["Select", "Details", "Inspect", "Back"];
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
const FILTERS = ["all", "running", "queued", "completed", "failed", "cancelled"] as const;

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
}

export interface Inspector extends Component {
  handleInput(data: string): void;
  update(view: TaskView): void;
  remove(id: string): void;
  select(id: string): void;
  openList(): void;
}

interface Row {
  row: string;
  start: number;
}

type Call = ToolActivity & { number: number };

/** From the innermost one, which Escape leaves first. */
type Level = "instructions" | "details" | "history" | "recent";

interface InspectedTask {
  view: TaskView;
  /** The output with its escape sequences. */
  raw: string;
  showsInstructions: boolean;
  showsHistory: boolean;
  /** The numbers of the calls whose details are shown. */
  openCalls: Set<number>;
  /** The number of the selected call, unless that is the latest one. */
  selectedCall?: number;
  /** Where the top row of each level starts. A level without an entry follows new output. */
  anchors: Map<Level, number>;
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

const availableCalls = ({ tools }: TaskView): Call[] => tools.map((tool, index) => ({ number: index + 1, ...tool }));

function levelOf({ view, showsInstructions, showsHistory, openCalls }: InspectedTask): Level {
  if (showsInstructions) return "instructions";
  if (availableCalls(view).some(({ number }) => openCalls.has(number))) return "details";
  return showsHistory ? "history" : "recent";
}

function shownCalls({ view, showsHistory, openCalls }: InspectedTask): Call[] {
  const calls = availableCalls(view);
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

function callDetails({ args, result, state, number }: Call, width: number, theme: Colors): Row[] {
  const outcome = result || (state === "running" ? "Still running. No result yet." : "");
  const sections = [
    ...(args ? [`Arguments\n${args}`] : []),
    ...(outcome ? [`${state === "failed" ? "Error" : "Result"}\n${outcome}`] : []),
  ];
  const text = stripTerminalSequences(sections.join("\n") || "No arguments or result");
  const indent = `     ${theme.fg("borderMuted", "│")} `;
  return wrapBody("", text, Math.max(1, width - visibleWidth(indent))).map(({ row, start }) => ({
    row: indent + row,
    start: callStart(number) + 1 + start,
  }));
}

/** As many of the items on each line as fit. */
function flow(items: string[], width: number, separator: string): string[] {
  const lines: string[] = [];
  for (const item of items) {
    const joined = [...lines.slice(-1), item].join(separator);
    if (lines.length > 0 && visibleWidth(joined) <= width) lines[lines.length - 1] = joined;
    else lines.push(item);
  }
  return lines;
}

/** A letter stays lowercase unless it has a modifier, because an uppercase one would need Shift. */
const nameKey = (key: string) =>
  key
    .split(/\+(?=.)/)
    .map((part) => KEY_NAMES[part.toLowerCase()] ?? (key.length === 1 ? part : capitalize(part)))
    .join("+");

export function createInspector({
  now,
  height,
  onClose,
  theme = NO_COLORS,
  keybindings = new KeybindingsManager(TUI_KEYBINDINGS),
  currentRun = () => [],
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

  function chooseLayout(width: number, hints: Hint[]) {
    const rows = typeof height === "number" ? height : height();
    const [full, brief] = [false, true].map((isBrief) => drawHints(hints, width, isBrief)) as [string[], string[]];
    const allHints = full.length > brief.length ? brief : full;
    // Not the current header's length: the layout would flip as metadata appears.
    const compact = rows < FULL_LAYOUT_ROWS + MIN_OUTPUT_ROWS + allHints.length;
    const narrowHints = hints.filter(([use]) => NARROW_USES.includes(use));
    const shown = compact || width < MIN_HINTS_WIDTH ? drawHints(narrowHints, width, true) : allHints;
    const last = shown.at(-1) ?? "";
    return {
      rows,
      compact,
      gap: rows >= ROOMY_ROWS ? [""] : [],
      footer: compact
        ? shown
        : [rule(width, theme), ...shown.slice(0, -1), spread(last, muted("Read-only"), width) ?? last],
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
    const right = note && ` ${accent(note)}`;
    const room = width - visibleWidth(left) - visibleWidth(right);
    return room > 0 ? left + rule(room, theme) + right : undefined;
  }

  function activityHeading({ view, showsHistory }: InspectedTask, shown: number, width: number): string[] {
    const total = countCalls(view);
    const unavailable = total - view.tools.length;
    const earlier = view.tools.length - shown;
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
    const count = `${shown} of ${total}`;
    const heading = notes.map((note) => drawHeading(label, width, { count, note })).find(Boolean);
    if (heading) return [heading];
    const shortNote = notes.at(-1)!;
    return [
      drawHeading(label, width, { count }) ?? `${accent(label)} ${muted(count)}`,
      ...(shortNote ? wrapTextWithAnsi(shortNote, width).map(accent) : []),
    ];
  }

  function layoutTask(task: InspectedTask, width: number) {
    const { rows, compact, gap, footer } = chooseLayout(width, HINTS);
    const { view, anchors } = task;
    const { id, agent, title, error, output, status } = view;
    const place = `${newestFirst().indexOf(task) + 1} of ${tasks.size}`;
    const symbol = drawStatus(status, theme);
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
    const isLive = status === "queued" || status === "running";
    const nav =
      gap.length > 0
        ? [spread(origin, muted(`${isLive ? "Live" : "Finished"} · Read-only`), width) ?? origin, rule(width, theme)]
        : [];
    // A long model identifier takes further rows, as long as some output stays in sight. The rest scrolls with it.
    const metaRows = compact ? 0 : Math.max(1, rows - footer.length - nav.length - 3);
    const meta = [title && agent, view.model, formatThinkingLevel(view), formatUsage(view.usage)];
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
      ...(titleLine.isCut ? wrapTextWithAnsi(`${title ? "Title" : "Agent"}: ${name}`, width) : []),
      ...metaLines.slice(metaRows).map(muted),
    ].map((row, index) => ({ row, start: DETAILS_START + index }));

    const level = levelOf(task);
    const calls = shownCalls(task);
    const selectedRow = selectedIndex(calls, task);
    const callsHeading = countCalls(view) > 0 ? [...gap, ...activityHeading(task, calls.length, width)] : [];
    const numberWidth = String(calls.at(-1)?.number).length;
    const callRows = calls.map((call, index) => {
      const number = muted(`${String(call.number).padStart(numberWidth)}.`);
      const lead = `${marker(index === selectedRow)}${number} ${accent(task.openCalls.has(call.number) ? "▾" : "▸")} `;
      const row = padText(lead + toolLine(call, width - visibleWidth(lead), theme, now()), width);
      return { row: highlight(row, index === selectedRow), start: callStart(call.number) };
    });

    const lead = error ? stripTerminalSequences(`Error: ${error}`) + (output ? "\n\n" : "") : "";
    const reply = lead || output ? wrapBody(lead, output, width) : [];
    const replyLabel = status === "completed" || status === "failed" ? "FINAL RESULT" : "LATEST AGENT MESSAGE";
    const headingOf = (label: string) => [...gap, drawHeading(label, width) ?? accent(label)];
    const replyHeading = reply.length > 0 ? headingOf(replyLabel) : [];

    // The recent calls stay above the output if there is room for both. All other rows scroll with it.
    const room = rows - header.length - footer.length;
    const outputRows = Math.min(MIN_OUTPUT_ROWS, details.length + reply.length);
    const roomForCalls = room - callsHeading.length - replyHeading.length - outputRows;
    const pinnedRows = Math.min(calls.length, roomForCalls);
    // The counts are pinned without any calls if none of these is left.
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
            ...callRows.flatMap((row, index) => {
              const call = calls[index]!;
              return task.openCalls.has(call.number) ? [row, ...callDetails(call, width, theme)] : [row];
            }),
          ];

    const content = level === "instructions" ? wrapBody("", stripTerminalSequences(view.task), width) : reply;
    const heading = level === "instructions" ? headingOf("ORIGINAL INSTRUCTIONS") : replyHeading;
    // The heading is always in sight unless there is something else to scroll to above the text.
    const isHeadingPinned = !compact && details.length + activity.length === 0;
    const pinned = [...pinnedCalls, ...(isHeadingPinned ? heading : [])];
    const body = [
      ...details,
      ...activity,
      ...(isHeadingPinned ? [] : heading.map((row) => ({ row, start: CALLS_END }))),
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
    const origin = padText(accent("← Conversation"), Math.floor((width - visibleWidth(name)) / 2));
    const statuses = inScope(scope).map(({ view }) => view.status);
    const chips = FILTERS.flatMap((status) => {
      const count = status === "all" ? statuses.length : statuses.filter((counted) => counted === status).length;
      const isShown = count > 0 || status === "all" || status === filter;
      return isShown ? [drawChip(`${capitalize(status)} ${count}`, status === filter)] : [];
    });
    const heading = spread(origin + name, tabs.join(" "), width);
    return [
      ...(heading ? [heading] : flow([name, ...tabs], width, " ")),
      rule(width, theme),
      ...flow(chips, width, " "),
    ];
  }

  function layoutList(width: number) {
    const { rows, compact, gap, footer } = chooseLayout(width, LIST_HINTS);
    const listed = listedTasks();
    const index = Math.max(
      0,
      listed.findIndex(({ id }) => id === selected),
    );
    // A newer task would otherwise take over the highlight from the one that replaced a task no longer listed.
    selected = listed[index]?.id ?? selected;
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

  function selectTask(id: string | undefined) {
    if (id === undefined) return;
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
    const last = body.findIndex(({ start }) => start === callStart(calls[selectedRow]!.number));
    if (last === -1) return;
    const first = selectedRow === 0 ? body.findIndex(({ start }) => start === CALLS_START) : last;
    const next = Math.max(Math.min(top, first), last - visible + 1);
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
    revealCall(task);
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
      filter = FILTERS[(FILTERS.indexOf(filter) + 1) % FILTERS.length]!;
      listFollowsSelection = true;
    }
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
    if (matchesOwn(data, "p")) {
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
    if (level === "instructions" || calls.length === 0) return;
    if (keybindings.matches(data, "tui.select.confirm")) return toggleDetails(task);
    if (matchesOwn(data, "h")) return toggleHistory(task);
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
      return { rows, footer, header: ["No subagent tasks yet."], body: [] };
    }
    const { rows, footer, header, body, visible, top, bottom, level } = layoutTask(task, width);
    // A resize can bring the end into view without a key press.
    if (level === "recent" && top === bottom) task.anchors.delete(level);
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
      } else {
        tasks.set(view.id, {
          view: { ...view, output },
          raw,
          showsInstructions: false,
          showsHistory: false,
          openCalls: new Set(),
          anchors: new Map(),
        });
      }
      selected ??= view.id;
    },

    remove(id) {
      const index = newestFirst().findIndex(({ view }) => view.id === id);
      tasks.delete(id);
      if (selected === id) selected = newestFirst()[Math.min(index, tasks.size - 1)]?.view.id;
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
      const room = Math.max(0, rows - footer.length);
      const padding = Array<string>(Math.max(0, room - header.length - body.length)).fill("");
      // A very short view loses header lines rather than the key hints.
      const lines = [...[...header, ...body, ...padding].slice(0, room), ...footer].slice(0, rows);
      // Other widgets or footer lines can leave fullscreen less room than `rows`. It clips around the cursor
      // marker, so marking the last hint keeps the hints on screen.
      return lines.map((line, index) => {
        const shown = truncateToWidth(line, width, "");
        return index === lines.length - 1 ? shown + CURSOR_MARKER : shown;
      });
    },

    handleInput(data) {
      if (showsList) handleListInput(data);
      else handleTaskInput(data);
    },

    invalidate() {},
  };
}
