import {
  CURSOR_MARKER,
  Key,
  matchesKey,
  stripTerminalSequences,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type Component,
} from "@earendil-works/pi-tui";
import {
  callsText,
  colorSymbol,
  countCalls,
  ICONS,
  metaLine,
  printable,
  renderProgress,
  toolLine,
  type Colors,
  type TaskStatus,
  type TaskView,
} from "./renderer.js";
import type { ToolActivity } from "./types.js";

/** Older output is dropped, so a long-running task cannot make every repaint slow. */
const MAX_OUTPUT_CHARS = 100_000;
const RECENT_CALLS = 4;
const HINTS =
  "←/→ Switch task · ↑/↓ Select · Enter Details · H History · P Instructions · PgUp/PgDn Scroll · L List · Esc Back";
/** Fits on one line of a 40-column terminal. */
const NARROW_HINTS = "↑↓ Select · Enter Details · Esc Back";
const LIST_HINTS = "↑/↓ Select · Enter Inspect · Tab Run/Session · F Filter · PgUp/PgDn Scroll · Esc Back";
const NARROW_LIST_HINTS = "↑↓ Select · Enter Inspect · Esc Back";
/** A narrower view names only the most important keys. */
const MIN_HINTS_WIDTH = 60;
/** The heading, title, metadata and separator. */
const FULL_HEADER_ROWS = 4;
/** The layout is compact when the full one could leave the output fewer rows than this. */
const MIN_OUTPUT_ROWS = 5;
const INSTRUCTIONS_LEAD = "Instructions:\n";
const FILTERS = ["all", "running", "queued", "completed", "failed", "cancelled"] as const;

/**
 * The positions of the rows above the output, which has those from 0 on. The error is just before it, at positions that
 * depend on its length. Each call has its own range, so that a row keeps its position as calls come, go and open.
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

function summarizeCalls({ view, showsHistory }: InspectedTask, shown: number): string {
  const total = countCalls(view);
  const earlier = showsHistory ? 0 : view.tools.length - shown;
  const unavailable = total - view.tools.length;
  return [
    shown < total ? `${shown} of ${callsText(total)}` : callsText(total),
    ...(earlier > 0 ? [`${earlier} earlier (H)`] : []),
    ...(unavailable > 0 ? [`${unavailable} unavailable`] : []),
  ].join(" · ");
}

function callDetails({ args, result, state, number }: Call, width: number): Row[] {
  const sections = [
    ...(args ? [`Arguments\n${args}`] : []),
    ...(result ? [`${state === "failed" ? "Error" : "Result"}\n${result}`] : []),
  ];
  const text = stripTerminalSequences(sections.join("\n") || "No arguments or result");
  return wrapBody("", text, Math.max(1, width - 4)).map(({ row, start }) => ({
    row: `    ${row}`,
    start: callStart(number) + 1 + start,
  }));
}

const matchesLetter = (data: string, letter: "f" | "h" | "l" | "p") =>
  matchesKey(data, letter) || matchesKey(data, `shift+${letter}`);

export function createInspector({
  now,
  height,
  onClose,
  theme = { fg: (_color, text) => text },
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

  const marker = (isSelected: boolean) => (isSelected ? theme.fg("accent", "› ") : "  ");
  const wrapDimmed = (text: string, width: number) => wrapTextWithAnsi(text, width).map((row) => theme.fg("dim", row));

  function chooseLayout(width: number, hints: string, narrowHints: string) {
    const rows = typeof height === "number" ? height : height();
    // Not the current header's length: the layout would flip as metadata appears.
    const compact = rows < FULL_HEADER_ROWS + MIN_OUTPUT_ROWS + wrapTextWithAnsi(hints, width).length;
    const shownHints = compact || width < MIN_HINTS_WIDTH ? narrowHints : hints;
    const separator = compact ? [] : [theme.fg("dim", "─".repeat(width))];
    return { rows, compact, hints: wrapDimmed(shownHints, width), separator };
  }

  function layoutTask(task: InspectedTask, width: number) {
    const { rows, compact, hints, separator } = chooseLayout(width, HINTS, NARROW_HINTS);
    const { view, anchors } = task;
    const { id, agent, title, error, output, status } = view;
    const position = `Task ${[...tasks.keys()].indexOf(id) + 1}/${tasks.size} · `;
    // The position changes as older tasks are dropped, unlike the number, which the live area shows in the same way.
    const identity = ` · ${status} #${id}`;
    // Only the name is cut, so that the status stays in sight. The compact line goes on after it, and is cut itself.
    const rest = compact ? "..." : "";
    const agentWidth = Math.max(0, width - position.length - identity.length - rest.length);
    const heading = printable(position + truncateToWidth(printable(agent), agentWidth) + identity);
    const meta = printable(metaLine(view, now()));
    const metaLines = wrapTextWithAnsi(`${ICONS[status]} ${meta || status}`, width);
    // A long model identifier takes further rows, as long as some output stays in sight. The rest scrolls with it.
    const metaRows = compact ? 0 : Math.max(1, rows - hints.length - FULL_HEADER_ROWS - 1);
    const compactLead = `${heading} · `;
    const compactRest = printable(`${ICONS[status]} ${[title, meta].filter(Boolean).join(" · ")}`);
    const compactLine = truncateToWidth(compactLead + compactRest, width);
    const header = compact
      ? [compactLine.slice(0, compactLead.length) + colorSymbol(compactLine.slice(compactLead.length), theme)]
      : [
          truncateToWidth(heading, width),
          ...(title ? [truncateToWidth(printable(title), width)] : []),
          ...metaLines.slice(0, metaRows).map((line) => colorSymbol(line, theme)),
          ...separator,
        ];

    const isCut = (text: string, room: number) => visibleWidth(printable(text)) > room;
    const isLineCut = compact && isCut(compactLead + compactRest, width);
    const titleWidth = compact
      ? width - visibleWidth(`${compactLead}${ICONS[status]} `) - (isLineCut ? "...".length : 0)
      : width;
    const details = [
      ...(isCut(agent, agentWidth) ? wrapTextWithAnsi(printable(`Agent: ${agent}`), width) : []),
      ...(title && isCut(title, titleWidth) ? wrapTextWithAnsi(printable(`Title: ${title}`), width) : []),
      ...metaLines.slice(metaRows),
    ].map((row, index) => ({ row, start: DETAILS_START + index }));

    const level = levelOf(task);
    const calls = shownCalls(task);
    const selectedRow = selectedIndex(calls, task);
    const summary = countCalls(view) > 0 ? wrapDimmed(summarizeCalls(task, calls.length), width) : [];
    const callRows = calls.map((call, index) => ({
      row: marker(index === selectedRow) + toolLine(call, width - 2, theme, now()),
      start: callStart(call.number),
    }));

    const lead = error ? stripTerminalSequences(`Error: ${error}`) + (output ? "\n\n" : "") : "";
    const reply = lead || output ? wrapBody(lead, output, width) : [];

    // The recent calls stay above the output if there is room for both. All other rows scroll with it.
    const room = rows - header.length - hints.length;
    const outputRows = Math.min(MIN_OUTPUT_ROWS, details.length + reply.length);
    const pinnedRows = Math.min(calls.length, room - summary.length - separator.length - outputRows);
    // The counts are pinned without any calls if none of these is left.
    const isPinned = !compact && level === "recent" && pinnedRows >= Math.min(1, calls.length);
    const firstPinned = Math.min(Math.max(0, selectedRow - pinnedRows + 1), calls.length - pinnedRows);
    const pinned =
      isPinned && summary.length > 0
        ? [...summary, ...callRows.slice(firstPinned, firstPinned + pinnedRows).map(({ row }) => row), ...separator]
        : [];
    const activity =
      isPinned || summary.length === 0
        ? []
        : [
            ...summary.map((row, index) => ({ row, start: CALLS_START + index })),
            ...callRows.flatMap((row, index) => {
              const call = calls[index]!;
              return task.openCalls.has(call.number) ? [row, ...callDetails(call, width)] : [row];
            }),
            ...(reply.length > 0 ? [{ row: theme.fg("dim", "─".repeat(width)), start: CALLS_END }] : []),
          ];

    const content =
      level === "instructions"
        ? wrapBody(INSTRUCTIONS_LEAD, stripTerminalSequences(view.task), width)
        : [...activity, ...reply];
    const body = [...details, ...content];
    const visible = Math.max(0, room - pinned.length);
    const bottom = Math.max(0, body.length - visible);
    const anchor = anchors.get(level);
    const anchored = anchor === undefined ? bottom : body.findLastIndex(({ start }) => start <= anchor);
    const top = Math.min(bottom, Math.max(0, anchored));
    return { rows, hints, header: [...header, ...pinned], body, visible, top, bottom, level };
  }

  const isListed = ({ view }: InspectedTask) =>
    (scope === "session" || currentRun().includes(view.id)) && (filter === "all" || view.status === filter);
  const listedTasks = () => [...tasks.values()].filter(isListed).map(({ view }) => view);

  function layoutList(width: number) {
    const { rows, hints, separator } = chooseLayout(width, LIST_HINTS, NARROW_LIST_HINTS);
    const listed = listedTasks();
    const index = Math.max(
      0,
      listed.findIndex(({ id }) => id === selected),
    );
    const heading = [
      "TaskCrew tasks",
      scope === "run" ? "Current run" : "Session",
      `${filter[0]!.toUpperCase()}${filter.slice(1)} (${listed.length})`,
    ].join(" · ");
    const header = [truncateToWidth(heading, width), ...separator];
    const visible = Math.max(0, rows - header.length - hints.length);
    if (listFollowsSelection) listTop = Math.min(index, Math.max(listTop, index - visible + 1));
    listTop = Math.min(listTop, Math.max(0, listed.length - visible));
    const rowWidth = Math.max(0, width - 2);
    const lines = renderProgress(listed, { now: now(), width: rowWidth, numbered: listed });
    const body = lines.map((line, row) => marker(row === index) + colorSymbol(truncateToWidth(line, rowWidth), theme));
    return { rows, hints, header, body, visible, listed, index };
  }

  function selectTask(id: string | undefined) {
    if (id === undefined) return;
    selected = id;
    listFollowsSelection = true;
  }

  function switchTask(step: number) {
    const ids = [...tasks.keys()];
    const index = selected === undefined ? 0 : ids.indexOf(selected);
    selectTask(ids[Math.min(ids.length - 1, Math.max(0, index + step))]);
  }

  /** Widens the list as far as the selected task needs. */
  function showList() {
    showsList = true;
    const task = selected === undefined ? undefined : tasks.get(selected);
    if (!task || isListed(task)) return;
    filter = "all";
    if (!isListed(task)) scope = "session";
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

  function handleListInput(data: string) {
    const { body, visible, listed, index } = layoutList(lastWidth);
    const page = Math.max(1, visible - 1);
    if (matchesKey(data, Key.escape)) onClose();
    else if (matchesKey(data, Key.up)) selectTask(listed[Math.max(0, index - 1)]?.id);
    else if (matchesKey(data, Key.down)) selectTask(listed[Math.min(listed.length - 1, index + 1)]?.id);
    else if (matchesKey(data, Key.enter) && listed[index]) {
      selected = listed[index].id;
      showsList = false;
      cameFromList = true;
    } else if (matchesKey(data, Key.pageUp) || matchesKey(data, Key.pageDown)) {
      listFollowsSelection = false;
      const next = listTop + (matchesKey(data, Key.pageUp) ? -page : page);
      listTop = Math.min(Math.max(0, body.length - visible), Math.max(0, next));
    } else if (matchesKey(data, Key.tab)) {
      scope = scope === "run" ? "session" : "run";
      listFollowsSelection = true;
    } else if (matchesLetter(data, "f")) {
      filter = FILTERS[(FILTERS.indexOf(filter) + 1) % FILTERS.length]!;
      listFollowsSelection = true;
    }
  }

  function handleTaskInput(data: string) {
    const task = selected === undefined ? undefined : tasks.get(selected);
    const level = task ? levelOf(task) : "recent";
    if (matchesKey(data, Key.escape)) {
      if (task && level !== "recent") leaveLevel(task, level);
      else if (cameFromList) showList();
      else onClose();
      return;
    }
    if (matchesLetter(data, "l")) return showList();
    if (matchesKey(data, Key.left)) return switchTask(-1);
    if (matchesKey(data, Key.right)) return switchTask(1);
    if (!task) return;
    if (matchesLetter(data, "p")) {
      if (level === "instructions") return leaveLevel(task, level);
      task.showsInstructions = true;
      task.anchors.set("instructions", -INSTRUCTIONS_LEAD.length);
      return;
    }
    if (matchesKey(data, Key.pageUp) || matchesKey(data, Key.pageDown)) {
      const { body, visible, top, bottom } = layoutTask(task, lastWidth);
      const page = Math.max(1, visible - 1);
      const next = Math.min(bottom, Math.max(0, top + (matchesKey(data, Key.pageUp) ? -page : page)));
      if (body[next] && (next < bottom || level === "instructions")) task.anchors.set(level, body[next].start);
      else task.anchors.delete(level);
      return;
    }

    const calls = shownCalls(task);
    if (level === "instructions" || calls.length === 0) return;
    if (matchesKey(data, Key.enter)) return toggleDetails(task);
    if (matchesLetter(data, "h")) return toggleHistory(task);
    const step = matchesKey(data, Key.up) ? -1 : matchesKey(data, Key.down) ? 1 : 0;
    if (step === 0) return;
    const next = Math.min(calls.length - 1, Math.max(0, selectedIndex(calls, task) + step));
    task.selectedCall = calls[next]!.number;
    revealCall(task);
  }

  function renderTask(width: number) {
    const task = selected === undefined ? undefined : tasks.get(selected);
    if (!task) {
      const { rows, hints, separator } = chooseLayout(width, HINTS, NARROW_HINTS);
      const header = [truncateToWidth("No subagent tasks yet.", width), ...separator];
      return { rows, hints, header, shown: [] };
    }
    const { rows, hints, header, body, visible, top, bottom, level } = layoutTask(task, width);
    // A resize can bring the end into view without a key press.
    if (level === "recent" && top === bottom) task.anchors.delete(level);
    return { rows, hints, header, shown: body.slice(top, top + visible).map(({ row }) => row) };
  }

  function renderList(width: number) {
    const { body, visible, ...layout } = layoutList(width);
    const empty = body.length === 0 ? [truncateToWidth("No tasks to list here.", width)] : [];
    return { ...layout, shown: [...empty, ...body.slice(listTop, listTop + visible)] };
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
      const index = [...tasks.keys()].indexOf(id);
      tasks.delete(id);
      if (selected === id) selected = [...tasks.keys()][Math.min(index, tasks.size - 1)];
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
      const { rows, hints, header, shown } = showsList ? renderList(width) : renderTask(width);
      const room = Math.max(0, rows - hints.length);
      const padding = Array<string>(Math.max(0, room - header.length - shown.length)).fill("");
      // A very short view loses header lines rather than the key hints.
      const lines = [...[...header, ...shown, ...padding].slice(0, room), ...hints].slice(0, rows);
      // Other widgets or footer lines can leave fullscreen less room than `rows`. It clips around the cursor
      // marker, so marking the last hint keeps the hints on screen.
      return lines.map((line, index) => (index === lines.length - 1 ? line + CURSOR_MARKER : line));
    },

    handleInput(data) {
      if (showsList) handleListInput(data);
      else handleTaskInput(data);
    },

    invalidate() {},
  };
}
