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
import { metaLine, printable, toolLabel, type TaskView } from "./renderer.js";

/** Older output is dropped, so a long-running task cannot make every repaint slow. */
const MAX_OUTPUT_CHARS = 100_000;
/** Finished tools fill the list up to this number. Every running one is listed. */
const SHOWN_TOOLS = 8;
const FOOTER = "←/→ switch task · ↑/↓ scroll · PgUp/PgDn page · P instructions · Esc back";
/** Fits on one line of a 40-column terminal. */
const COMPACT_FOOTER = "←→ task · ↑↓ PgUp/PgDn scroll · Esc back";
/** The heading, title, metadata, tools and separator. */
const FULL_HEADER_ROWS = 5;
/** The layout is compact when the full one could leave the output fewer rows than this. */
const MIN_OUTPUT_ROWS = 5;
const INSTRUCTIONS_LEAD = "Instructions:\n";

export interface InspectorOptions {
  now(): number;
  height: number | (() => number);
  onClose(): void;
}

export interface Inspector extends Component {
  handleInput(data: string): void;
  update(view: TaskView): void;
  remove(id: string): void;
  select(id: string): void;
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

export function createInspector({ now, height, onClose }: InspectorOptions): Inspector {
  /** `raw` is the output with its escape sequences. */
  const views = new Map<string, TaskView & { raw: string }>();
  /** Where in its output each scrolled-up task's top row starts. A task without an entry follows new output. */
  const anchors = new Map<string, number>();
  /** The same for the instructions of each task that shows these in the place of its output. */
  const instructionAnchors = new Map<string, number>();
  let selected: string | undefined;
  let lastWidth = 80;

  /** Output is dropped from the front as it grows, which moves the text the user is reading. */
  function moveAnchor(id: string, raw: string, output: string) {
    const anchor = anchors.get(id);
    const previous = views.get(id);
    if (anchor === undefined || anchor < 0 || !previous || raw.startsWith(previous.raw)) return;
    // Matched with the escape sequences still in place, because a cut inside one leaves its rest behind as text.
    const kept = stripTerminalSequences(raw.slice(0, overlap(previous.raw, raw)));
    const moved = anchor - (previous.output.length - kept.length);
    if (moved >= 0) anchors.set(id, moved);
    else if (!output.startsWith(previous.output.slice(0, anchor))) anchors.set(id, 0);
  }

  /** The positions of the rows count from the end of the lead. */
  function wrapBody(lead: string, content: string, width: number) {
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

  function layout(width: number) {
    const view = selected === undefined ? undefined : views.get(selected);
    const rows = typeof height === "number" ? height : height();
    const fullHints = wrapTextWithAnsi(FOOTER, width);
    // Not the current header's length: the layout would flip as metadata and tools appear.
    const compact = rows < FULL_HEADER_ROWS + MIN_OUTPUT_ROWS + fullHints.length;
    const hints = compact ? wrapTextWithAnsi(COMPACT_FOOTER, width) : fullHints;
    const fitHeader = (lines: string[]) =>
      (compact ? [lines.join(" · ")] : [...lines, "─".repeat(width)]).map((line) =>
        truncateToWidth(printable(line), width),
      );
    const outputRows = (header: string[]) => Math.max(0, rows - header.length - hints.length);
    if (!view) {
      const header = fitHeader(["No subagent tasks yet."]);
      return { rows, hints, header, body: [], visible: outputRows(header), top: 0, bottom: 0 };
    }

    // Running tools first, then the newest, because a narrow terminal cuts the end of the line.
    const toolLabels = view.tools
      .toReversed()
      .sort((a, b) => Number(b.state === "running") - Number(a.state === "running"))
      .filter(({ state }, index) => state === "running" || index < SHOWN_TOOLS)
      .map(toolLabel)
      .join(" · ");
    const meta = printable(metaLine(view, now()));
    const metaLines = meta ? wrapTextWithAnsi(meta, width) : [];
    // A long model identifier takes further rows, as long as some output stays in sight. The rest scrolls with it.
    const metaRows = compact ? 0 : Math.max(1, rows - hints.length - FULL_HEADER_ROWS - 1);
    const { id, agent, title, task, error, output } = view;
    const position = `Task ${[...views.keys()].indexOf(id) + 1}/${views.size} · `;
    // The position changes as older tasks are dropped, unlike the number, which the live area shows in the same way.
    const status = ` · ${view.status} #${id}`;
    // Only the name is cut, so that the status stays in sight. The compact line goes on after it, and is cut itself.
    const rest = compact ? "..." : "";
    const agentWidth = Math.max(0, width - position.length - status.length - rest.length);
    const heading = position + truncateToWidth(printable(agent), agentWidth) + status;
    const tools = toolLabels ? [`Tools: ${toolLabels}`] : [];
    const headerLines = [
      heading,
      ...(title ? [title] : []),
      ...(compact && meta ? [meta] : metaLines.slice(0, metaRows)),
      ...tools,
    ];
    const header = fitHeader(headerLines);

    const isCut = (text: string, room: number) => visibleWidth(printable(text)) > room;
    const wrap = (lines: string[]) => lines.flatMap((line) => wrapTextWithAnsi(printable(line), width));
    const isLineCut = compact && isCut(headerLines.join(" · "), width);
    const titleWidth = compact ? width - visibleWidth(`${heading} · `) - (isLineCut ? "...".length : 0) : width;
    const cut = wrap([
      ...(isCut(agent, agentWidth) ? [`Agent: ${agent}`] : []),
      ...(title && isCut(title, titleWidth) ? [`Title: ${title}`] : []),
    ]);
    // Last, because they come and go, which would move the rows below them.
    const cutTools = wrap(tools.filter((line) => isLineCut || isCut(line, width)));
    // Positioned before the error, whose positions are negative too and depend on its length.
    const details = [...cut, ...metaLines.slice(metaRows), ...cutTools].map((row, index) => ({
      row,
      start: Number.MIN_SAFE_INTEGER + index,
    }));
    const lead = error ? stripTerminalSequences(`Error: ${error}`) + (output ? "\n\n" : "") : "";
    const content = instructionAnchors.has(id)
      ? wrapBody(INSTRUCTIONS_LEAD, stripTerminalSequences(task), width)
      : wrapBody(lead, output, width);
    const body = [...details, ...content];
    const visible = outputRows(header);
    const bottom = Math.max(0, body.length - visible);
    const anchor = instructionAnchors.get(id) ?? anchors.get(id);
    const anchored = anchor === undefined ? bottom : body.findLastIndex(({ start }) => start <= anchor);
    return { rows, hints, header, body, visible, top: Math.min(bottom, Math.max(0, anchored)), bottom, view };
  }

  function switchTask(step: number) {
    const ids = [...views.keys()];
    const index = selected === undefined ? 0 : ids.indexOf(selected);
    selected = ids[Math.min(ids.length - 1, Math.max(0, index + step))];
  }

  return {
    update(view) {
      const raw = view.output.slice(-MAX_OUTPUT_CHARS);
      const output = stripTerminalSequences(raw);
      moveAnchor(view.id, raw, output);
      views.set(view.id, { ...view, raw, output });
      selected ??= view.id;
    },

    remove(id) {
      const index = [...views.keys()].indexOf(id);
      views.delete(id);
      anchors.delete(id);
      instructionAnchors.delete(id);
      if (selected === id) selected = [...views.keys()][Math.min(index, views.size - 1)];
    },

    select(id) {
      if (views.has(id)) selected = id;
    },

    render(width) {
      lastWidth = width;
      const { rows, hints, header, body, visible, top, bottom, view } = layout(width);
      // A resize can bring the end into view without a key press.
      if (view && top === bottom && !instructionAnchors.has(view.id)) anchors.delete(view.id);
      const shown = body.slice(top, top + visible).map(({ row }) => row);
      const padding = Array<string>(visible - shown.length).fill("");
      // A very short view loses header lines rather than the key hints.
      const above = [...header, ...shown, ...padding].slice(0, Math.max(0, rows - hints.length));
      const lines = [...above, ...hints].slice(0, rows);
      // Other widgets or footer lines can leave fullscreen less room than `rows`. It clips around the cursor
      // marker, so marking the last hint keeps the hints on screen.
      return lines.map((line, index) => (index === lines.length - 1 ? line + CURSOR_MARKER : line));
    },

    handleInput(data) {
      if (matchesKey(data, Key.escape)) return onClose();
      if (matchesKey(data, Key.left)) return switchTask(-1);
      if (matchesKey(data, Key.right)) return switchTask(1);

      const { body, visible, top, bottom, view } = layout(lastWidth);
      if (view && (matchesKey(data, "p") || matchesKey(data, "shift+p"))) {
        if (!instructionAnchors.delete(view.id)) instructionAnchors.set(view.id, -INSTRUCTIONS_LEAD.length);
        return;
      }
      const page = Math.max(1, visible - 1);
      const step = matchesKey(data, Key.up)
        ? -1
        : matchesKey(data, Key.down)
          ? 1
          : matchesKey(data, Key.pageUp)
            ? -page
            : matchesKey(data, Key.pageDown)
              ? page
              : 0;
      if (!view || step === 0) return;
      const next = Math.min(bottom, Math.max(0, top + step));
      const { start } = body[next]!;
      if (instructionAnchors.has(view.id)) instructionAnchors.set(view.id, start);
      else if (next < bottom) anchors.set(view.id, start);
      else anchors.delete(view.id);
    },

    invalidate() {},
  };
}
