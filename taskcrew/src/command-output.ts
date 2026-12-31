import { StringDecoder } from "node:string_decoder";
import type { createCommandLogStore } from "./command-logs.js";
import type { RunResult } from "./runner.js";

export const COMMAND_OUTPUT_LIMITS = {
  recentLines: 2_000,
  recentBytes: 50 * 1024,
  success: { lines: 5, chars: 500 },
  failure: { lines: 15, chars: 1_500 },
  groupedChars: 3_000,
  pageLines: 100,
  pageChars: 8_000,
  perCommand: 10 * 1024 * 1024,
  perSession: 100 * 1024 * 1024,
};

export interface CommandOutputInfo {
  readonly truncated: boolean;
  readonly missing: boolean;
  readonly gap: boolean;
  readonly moreAvailable: boolean;
}

export function commandOutputNotice(info: CommandOutputInfo): string {
  if (info.gap)
    return "Output truncated; earlier output is unavailable in the gap between the temporary log and recent output.";
  if (info.missing) return "Output truncated; earlier output is unavailable.";
  return info.truncated ? "Output truncated here; earlier output is available from the temporary log." : "";
}

export type CommandSummary = Pick<RunResult, "status" | "durationMs" | "exitCode" | "error">;

export function formatCommandResult(
  number: number,
  { status, durationMs, exitCode, error }: CommandSummary,
  info: CommandOutputInfo,
  excerpt: { text: string; truncated: boolean },
): string {
  const timing = [
    durationMs === undefined ? undefined : `${durationMs} ms`,
    exitCode === undefined ? undefined : `exit code ${exitCode}`,
  ]
    .filter(Boolean)
    .join(", ");
  return [
    `Command #${number} ${status}${timing ? ` (${timing})` : ""}.`,
    error,
    commandOutputNotice(info),
    excerpt.truncated && "Excerpt truncated; recent retained output can be requested with taskcrew_output.",
    excerpt.text,
  ]
    .filter(Boolean)
    .join("\n");
}

type LogStore = ReturnType<typeof createCommandLogStore>;
type Log = NonNullable<Awaited<ReturnType<LogStore["create"]>>>;
const LF = 10;
const PAGE_HEADER_CHARS = 512;

function breaks(bytes: Buffer): number {
  let count = 0;
  for (let at = bytes.indexOf(LF); at !== -1; at = bytes.indexOf(LF, at + 1)) count++;
  return count;
}

function tailStart(bytes: Buffer, maxLines: number, minStart: number): number {
  let end = bytes.length - (bytes.at(-1) === LF ? 1 : 0);
  for (let i = 0; i < maxLines && end > minStart; i++) {
    end = bytes.lastIndexOf(LF, end - 1);
    if (i === maxLines - 1) return Math.max(minStart, end + 1);
  }
  return minStart;
}

function wholeCharacter(bytes: Buffer, start: number): number {
  while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start++;
  return start;
}

function boundedLines(bytes: Buffer, limit: number, startLine?: number) {
  const latest = startLine === undefined;
  let start = latest ? tailStart(bytes, limit, 0) : 0;
  for (let line = 1; line < (startLine ?? 1); line++) start = bytes.indexOf(LF, start) + 1;
  let end = bytes.length;
  if (!latest) {
    for (let i = 0, at = start; i < limit; i++, at++) {
      at = bytes.indexOf(LF, at);
      if (at === -1) break;
      if (i === limit - 1) end = at + 1;
    }
  }
  const hasNewline = bytes[end - 1] === LF;
  const value = new StringDecoder("utf8").write(bytes.subarray(start, end - Number(hasNewline)));
  const chars = COMMAND_OUTPUT_LIMITS.pageChars - PAGE_HEADER_CHARS;
  let left = 0;
  let right = value.length;
  let longLineTruncated = false;
  if (right > chars) {
    if (latest) {
      const cut = right - chars;
      const newline = value.indexOf("\n", cut - 1);
      longLineTruncated = newline === -1;
      left = longLineTruncated ? cut + Number(/[\uDC00-\uDFFF]/.test(value[cut]!)) : newline + 1;
    } else {
      const newline = value.lastIndexOf("\n", chars);
      longLineTruncated = newline === -1;
      right = longLineTruncated ? chars - Number(/[\uD800-\uDBFF]/.test(value[chars - 1]!)) : newline;
    }
  }
  const text = value.slice(left, right);
  const from =
    (startLine ?? breaks(bytes.subarray(0, start)) + 1) + (left ? value.slice(0, left).split("\n").length - 1 : 0);
  const to = from + text.split("\n").length - 1;
  return { text, from, to, longLineTruncated };
}

const lineCount = (bytes: Buffer) => breaks(bytes) + Number(bytes.length > 0 && bytes.at(-1) !== LF);

export function createCommandOutput(logs: LogStore) {
  let recent = Buffer.alloc(0);
  let droppedBytes = 0;
  let droppedBreaks = 0;
  let clippedFirst = false;
  let log: Log | undefined;
  const info: CommandOutputInfo = {
    get truncated() {
      return droppedBytes > 0;
    },
    get missing() {
      return droppedBytes > (log?.retainedBytes() ?? 0);
    },
    get gap() {
      const saved = log?.retainedBytes() ?? 0;
      return saved > 0 && droppedBytes > saved;
    },
    get moreAvailable() {
      return droppedBytes > 0 && (log?.retainedBytes() ?? 0) > 0;
    },
  };

  function append(text: string): void | Promise<void> {
    const chunk = Buffer.from(text);
    const joined = Buffer.concat([recent, chunk]);
    const { recentBytes, recentLines } = COMMAND_OUTPUT_LIMITS;
    const start = wholeCharacter(joined, tailStart(joined, recentLines, Math.max(0, joined.length - recentBytes)));
    const firstOverflow = start > 0 && droppedBytes === 0;
    if (start > 0) {
      droppedBytes += start;
      droppedBreaks += breaks(joined.subarray(0, start));
      clippedFirst = joined[start - 1] !== LF;
      recent = Buffer.from(joined.subarray(start));
    } else recent = joined;
    if (firstOverflow) {
      return logs.create().then((created) => {
        log = created;
        log?.write(joined);
      });
    }
    log?.write(chunk);
  }

  function page(offset: number | undefined, limit: number) {
    const recentFrom = droppedBreaks + 1;
    const recentCount = lineCount(recent);
    const total = droppedBreaks + recentCount;
    let saved = log?.retainedBytes() ?? 0;
    let bytes: Buffer = recent;
    let first = recentFrom;
    let last = total;
    const wantsEarlier =
      offset === undefined
        ? recentCount < limit || (recentCount === limit && clippedFirst)
        : offset < recentFrom || (offset === recentFrom && clippedFirst);
    if (saved && wantsEarlier && (offset !== undefined || saved >= droppedBytes)) {
      const prefix = log?.read();
      if (!prefix) saved = 0;
      else if (saved >= droppedBytes) {
        bytes = Buffer.concat([prefix.subarray(0, droppedBytes), recent]);
        first = 1;
      } else if (offset !== undefined) {
        const savedLines = lineCount(prefix);
        if (offset <= savedLines) {
          bytes = prefix;
          first = 1;
          last = savedLines;
        }
      }
    }
    const missing = droppedBytes > saved;
    const gap = missing && saved > 0;
    const start = offset ?? first;
    const range =
      start >= first && start <= last
        ? boundedLines(bytes, limit, offset === undefined ? undefined : start - first + 1)
        : undefined;
    const from = range && range.from + first - 1;
    const to = range && range.to + first - 1;
    const next = to === undefined ? Math.max(start, first) : to + 1;
    const nextOffset = next <= last ? next : next <= total ? Math.max(next, recentFrom) : undefined;
    const longLineTruncated =
      !!range &&
      (range.longLineTruncated ||
        (bytes === recent && clippedFirst && from === recentFrom) ||
        (bytes !== recent && gap && to === last && bytes.at(-1) !== LF));
    // A long last line can be read from either end but has no further line offset.
    const otherEnd = to === total && (range?.longLineTruncated || (gap && longLineTruncated));
    return {
      text: range?.text ?? "",
      from,
      to,
      total,
      nextOffset,
      longLineTruncated,
      gap,
      missing,
      truncated: missing || longLineTruncated,
      moreAvailable:
        otherEnd ||
        nextOffset !== undefined ||
        (from !== undefined && (from > first || (bytes === recent && saved > 0))),
    };
  }

  return {
    append,
    info,
    page,
    recent: () => recent.toString(),
    excerpt(success: boolean, remaining = Infinity) {
      const { lines, chars } = success ? COMMAND_OUTPUT_LIMITS.success : COMMAND_OUTPUT_LIMITS.failure;
      const start = tailStart(recent, lines, 0);
      const end = recent.length - (recent.at(-1) === LF ? 1 : 0);
      const window = recent.toString("utf8", start, end);
      let cut = Math.max(0, window.length - Math.min(chars, remaining));
      if (cut > 0 && /[\uDC00-\uDFFF]/.test(window[cut]!)) cut++;
      const clipped = start > 0 || cut > 0;
      return {
        text: window.slice(cut),
        truncated: clipped || info.truncated,
        moreAvailable: clipped || info.moreAvailable,
      };
    },
    complete: () => log?.complete(),
  };
}
