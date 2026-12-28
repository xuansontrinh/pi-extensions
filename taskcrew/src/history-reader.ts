import { lstat, readFile, realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { isContentBlock, isCount, isOptionalString, isRecord, isToolResult, resultText } from "./events.js";
import { cut, newToolLog, recordTool } from "./execution-state.js";
import { expiryMarker } from "./history-cleanup.js";
import { historyDirectory, SESSION_SUFFIX } from "./history.js";
import { errorCode } from "./process-ownership.js";
import type { TaskView } from "./renderer.js";
import type { ToolActivity } from "./types.js";
import { isRandomUUID } from "./windows-scratch-lease.js";

const ARGUMENTS_NOT_SAVED = "Not saved.";
const ARGUMENTS_TOO_LONG = "Not saved, because they are too long.";
const RESULT_NOT_SAVED = "Not saved, because another tool made this call.";

interface Message {
  text: string;
  /** The number of calls that the child had made before. */
  after: number;
}

/** What a saved session tells of a task for display, without its system instructions and private reasoning. */
export interface ChildHistory {
  state: "complete" | "incomplete" | "missing" | "expired";
  calls: ToolActivity[];
  /** What the child said before it went on. */
  messages: Message[];
  /** What it said last, if it made no more calls. The parent can have received something else in its place. */
  reply?: Message & { isBrokenOff: boolean };
}

const withoutActivity = (state: ChildHistory["state"]): ChildHistory => ({ state, calls: [], messages: [] });

function parseEntry(line: string): Record<string, unknown> | undefined {
  try {
    const entry: unknown = JSON.parse(line);
    return isRecord(entry) ? entry : undefined;
  } catch {
    return undefined;
  }
}

const isFilled = (value: unknown): value is string => typeof value === "string" && value !== "";

const isNamedCall = (call: unknown): call is Record<string, any> =>
  isRecord(call) && isFilled(call.id) && isFilled(call.name);

const isNestedCall = (call: unknown) =>
  isNamedCall(call) &&
  (call.status === "ok" || call.status === "error") &&
  isRecord(call.arguments) &&
  isOptionalString(call.error);

const isSize = (value: unknown) => value !== undefined && isCount(value);

const durationOf = ({ durationMs }: Record<string, any>) => (isSize(durationMs) ? { durationMs } : {});

/** The calls that a tool made, of which Pi saves no results, and whether all of what it saves is there and valid. */
function readNestedCalls({ nestedCalls }: Record<string, any>) {
  if (nestedCalls === undefined) return { nested: [], isWhole: true };
  const saved: unknown[] = isRecord(nestedCalls) && Array.isArray(nestedCalls.calls) ? nestedCalls.calls : [];
  return {
    nested: saved.filter(isNamedCall),
    // Pi leaves out long arguments, and all calls after the first few hundred. A damaged record can still claim to be
    // complete.
    isWhole: nestedCalls?.complete === true && Array.isArray(nestedCalls.calls) && saved.every(isNestedCall),
  };
}

/** Whether no line is damaged or missing, apart from any at the end. */
function isIntact([header, ...entries]: ReturnType<typeof parseEntry>[]): boolean {
  const ids = new Set<unknown>([null]);
  return (
    header?.type === "session" &&
    entries.every((entry) => isFilled(entry?.id) && !ids.has(entry.id) && ids.has(entry.parentId) && ids.add(entry.id))
  );
}

/** The real path of a session that the extension saved, or would have if the file is gone, and of no other file. */
async function locateSession(file: string): Promise<string | undefined> {
  const directory = historyDirectory(await realpath(getAgentDir()));
  const name = basename(file);
  if (!name.endsWith(SESSION_SUFFIX) || !isRandomUUID(basename(name, SESSION_SUFFIX))) return undefined;
  return (await realpath(dirname(file))) === directory ? join(directory, name) : undefined;
}

/** Reads a saved session of the extension's own, and no other file. */
export async function readChildHistory(file: string): Promise<ChildHistory> {
  let content: string;
  try {
    const own = await locateSession(file);
    if (!own || !(await lstat(own)).isFile()) return withoutActivity("missing");
    content = await readFile(own, "utf8");
  } catch (error) {
    return withoutActivity(errorCode(error) === "ENOENT" ? "missing" : "incomplete");
  }

  const entries = content.split("\n").filter(Boolean).map(parseEntry);
  const log = newToolLog();
  const messages: Message[] = [];
  let reply: ChildHistory["reply"];
  /** Unset once a damaged part can have held a call, whose result then has none to belong to. */
  let hasAllCalls = isIntact(entries);
  let isWhole = true;
  for (const entry of entries) {
    if (entry?.type !== "message") continue;
    const { message } = entry;
    if (!isRecord(message) || !isFilled(message.role)) hasAllCalls = false;
    else if (message.role === "toolResult") {
      const { toolCallId: id, toolName: name, isError } = message;
      const nestedCalls = readNestedCalls(message);
      isWhole &&= isToolResult(message) && nestedCalls.isWhole;
      // All of them start before any ends, because a call has to be running when one that it made is recorded.
      for (const { id, name, arguments: args, argumentsBytes } of nestedCalls.nested) {
        const call = recordTool(log, {
          type: "tool_start",
          id,
          name,
          args,
          parentId: id.slice(0, id.lastIndexOf("/")),
        });
        if (args === undefined) call.args = isSize(argumentsBytes) ? ARGUMENTS_TOO_LONG : ARGUMENTS_NOT_SAVED;
      }
      for (const call of nestedCalls.nested) {
        const { id, name, status, error } = call;
        if (status !== "ok" && status !== "error") continue;
        const isError = status === "error";
        const result = isError ? (typeof error === "string" ? error : "") : RESULT_NOT_SAVED;
        const outcome = { id, name, isError, result, ...durationOf(call) };
        recordTool(log, { type: "tool_end", ...outcome }, { isInOrder: true });
      }
      const isRequested = log.tools.some((tool) => tool.state === "running" && tool.id === id && tool.name === name);
      isWhole &&= isRequested;
      // It would show as a call that the child never made.
      if (!isFilled(id) || !isFilled(name) || (!isRequested && hasAllCalls)) continue;
      // Without its outcome, the call would look as if it had succeeded.
      if (typeof isError !== "boolean") continue;
      const result = resultText(message);
      const outcome = { id, name, isError, ...(result && { result }), ...durationOf(message) };
      recordTool(log, { type: "tool_end", ...outcome }, { isInOrder: true });
    } else if (message.role === "assistant") {
      const saved: unknown[] = Array.isArray(message.content) ? message.content : [];
      const blocks = saved.filter(isContentBlock).filter((block) => block.type !== "toolCall" || isNamedCall(block));
      hasAllCalls &&= Array.isArray(message.content) && blocks.length === saved.length;
      const text = blocks.map((block) => (block.type === "text" ? block.text : "")).join("");
      // Pi runs none of the calls of a message that broke off.
      const isBrokenOff = message.stopReason === "error" || message.stopReason === "aborted";
      const requests = isBrokenOff ? [] : blocks.filter(({ type }) => type === "toolCall");
      if (reply) messages.push({ text: reply.text, after: reply.after });
      reply = undefined;
      if (text.trim()) {
        const said = { text: cut(text), after: log.count };
        if (requests.length > 0) messages.push(said);
        else reply = { ...said, isBrokenOff };
      }
      for (const { id, name, arguments: args } of requests) recordTool(log, { type: "tool_start", id, name, args });
    }
  }
  return {
    state: hasAllCalls && isWhole ? "complete" : "incomplete",
    calls: log.tools.map(({ id: _id, state, ...call }) => ({
      ...call,
      state: state === "running" ? "unfinished" : state,
    })),
    messages,
    ...(reply && { reply }),
  };
}

/** Tells from how the task ended whether its history lacks its end, and from what cleanup left whether it has expired. */
export async function readTaskHistory({
  status,
  history: { file },
}: Pick<TaskView, "status"> & Required<Pick<TaskView, "history">>): Promise<ChildHistory> {
  const saved = await readChildHistory(file);
  if (saved.state === "complete" && status === "completed" && saved.reply?.isBrokenOff !== false) {
    return { ...saved, state: "incomplete" };
  }
  if (saved.state !== "missing") return saved;
  const own = await locateSession(file).catch(() => undefined);
  const hasExpired = own && (await lstat(expiryMarker(own)).catch(() => undefined));
  return hasExpired ? { ...saved, state: "expired" } : saved;
}
