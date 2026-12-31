import type { Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { renderLive, type TaskView } from "../../src/renderer.js";
import { NOW, plain, plainTheme } from "./inspection.js";

interface Style {
  bold: boolean;
  color?: string | undefined;
  background?: string | undefined;
}

const names: string[] = [];
function codeOf(name: string) {
  if (!names.includes(name)) names.push(name);
  return names.indexOf(name);
}

/** Its sequences take up no width, and `styleOf` reads the names of the colors back from them. */
export const namingTheme = {
  fg: (color: string, text: string) => `\x1b[38;5;${codeOf(color)}m${text}\x1b[39m`,
  bg: (color: string, text: string) => `\x1b[48;5;${codeOf(color)}m${text}\x1b[49m`,
  bold: (text: string) => `\x1b[1m${text}\x1b[22m`,
} as unknown as Theme;

export const terminalLayouts = [60, 110].flatMap((width) => [
  { width, palette: "color", theme: namingTheme },
  { width, palette: "monochrome", theme: plainTheme },
]);

const nameOf = (codes: string) => names[Number(codes.match(/^[34]8;5;(\d+)$/)?.[1])] ?? codes;

function restyle(style: Style, codes: string): Style {
  if (/^0?$/.test(codes)) return { bold: false };
  if (codes === "1" || codes === "22") return { ...style, bold: codes === "1" };
  if (codes === "39") return { ...style, color: undefined };
  if (codes === "49") return { ...style, background: undefined };
  if (/^(?:3[0-7]|9[0-7]|38;.+)$/.test(codes)) return { ...style, color: nameOf(codes) };
  if (/^(?:4[0-7]|10[0-7]|48;.+)$/.test(codes)) return { ...style, background: nameOf(codes) };
  return style;
}

/** How the text looks where it was last written. */
export function styleOf(text: string, written: string): Style | undefined {
  let style: Style = { bold: false };
  let shown = "";
  const styles: Style[] = [];
  for (const [char, codes] of written.matchAll(/\x1b\[([\d;]*)m|[^]/g)) {
    if (codes !== undefined) style = restyle(style, codes);
    else {
      shown += char;
      styles.push(style);
    }
  }
  return styles[shown.lastIndexOf(text)];
}

export const isRule = (row: string) => /^─+$/.test(row);

type BoardOptions = Partial<Parameters<typeof renderLive>[1]>;

/** The live board as a terminal of its width shows it. */
export function boardRows(views: readonly TaskView[], options: BoardOptions = {}) {
  const { width = 100 } = options;
  const rows = renderLive(views, { now: NOW, rows: 12, width, ...options });
  return plain(rows.map((row) => truncateToWidth(row, width, "")))
    .split("\n")
    .map((row) => row.trimEnd());
}

export const headerOf = (rows: string[]) => rows.find((row) => !isRule(row)) ?? "";

const TASK_ROW = /^(?:[› ] )?#\S+ +[▶✗○✓⊘?] /;
const AFTER_TASKS = /^(?:─+|\s*\+?\d+ (?:more|of)\b.*|.*\bEsc Back\b.*|.*\/taskcrew Tasks|)$/;

/** The one or two rows of each task on the board or in the list. */
export function taskBlocks(rows: string[]) {
  const blocks: string[][] = [];
  let isOpen = false;
  for (const row of rows) {
    if (TASK_ROW.test(row)) {
      blocks.push([row]);
      isOpen = true;
    } else {
      isOpen &&= !AFTER_TASKS.test(row);
      if (isOpen) blocks.at(-1)!.push(row);
    }
  }
  return blocks;
}
