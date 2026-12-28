import { readFile, realpath } from "node:fs/promises";
import { basename, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { DEFAULT_CONFIG, loadConfig } from "./config.js";
import { isContentBlock, isRecord, isToolResult, resultText } from "./events.js";
import { cut, newToolLog, recordTool } from "./execution-state.js";
import { expiryCutoff } from "./history-cleanup.js";
import { historyDirectory } from "./history.js";
import { errorCode } from "./process-ownership.js";
import type { TaskView } from "./renderer.js";
import type { ToolActivity } from "./types.js";

const ARGUMENTS_NOT_SAVED = "Not saved, because they are too long.";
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

/** The calls that a tool made, of which Pi saves no results. */
const nestedCallsIn = ({ nestedCalls }: Record<string, any>): Record<string, any>[] =>
  isRecord(nestedCalls) && Array.isArray(nestedCalls.calls)
    ? nestedCalls.calls.filter((call) => isRecord(call) && typeof call.id === "string" && typeof call.name === "string")
    : [];

/** Whether no line is damaged or missing, apart from any at the end. */
function isIntact([header, ...entries]: ReturnType<typeof parseEntry>[]): boolean {
  const ids = new Set<unknown>([null]);
  return (
    header?.type === "session" &&
    entries.every((entry) => entry !== undefined && ids.has(entry.parentId) && ids.add(entry.id))
  );
}

/** Reads a saved session of the extension's own, and no other file. */
export async function readChildHistory(file: string): Promise<ChildHistory> {
  let content: string;
  try {
    const own = join(historyDirectory(await realpath(getAgentDir())), basename(file));
    if ((await realpath(file)) !== own) return withoutActivity("missing");
    content = await readFile(own, "utf8");
  } catch (error) {
    return withoutActivity(errorCode(error) === "ENOENT" ? "missing" : "incomplete");
  }

  const entries = content.split("\n").filter(Boolean).map(parseEntry);
  const log = newToolLog();
  const messages: Message[] = [];
  let reply: ChildHistory["reply"];
  let isCut = false;
  for (const entry of entries) {
    const message = entry?.type === "message" ? entry.message : undefined;
    if (!isRecord(message)) continue;
    if (isToolResult(message)) {
      const { toolCallId: id, toolName: name, isError } = message;
      const result = resultText(message);
      const nested = nestedCallsIn(message);
      // Pi leaves out long arguments, and all calls after the first few hundred.
      isCut ||= message.nestedCalls?.complete === false;
      // All of them start before any ends, because a call has to be running when one that it made is recorded.
      for (const { id, name, arguments: args } of nested) {
        recordTool(log, { type: "tool_start", id, name, args, parentId: id.slice(0, id.lastIndexOf("/")) });
        if (args === undefined) log.tools.at(-1)!.args = ARGUMENTS_NOT_SAVED;
      }
      for (const { id, name, status, error = "" } of nested) {
        if (status === "unfinished") continue;
        const isError = status === "error";
        recordTool(log, { type: "tool_end", id, name, isError, result: isError ? error : RESULT_NOT_SAVED });
      }
      recordTool(log, { type: "tool_end", id, name, isError, ...(result && { result }) });
    } else if (message.role === "assistant" && Array.isArray(message.content)) {
      const blocks = message.content.filter(isContentBlock);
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
    state: isIntact(entries) && !isCut ? "complete" : "incomplete",
    calls: log.tools.map(({ id: _id, state, ...call }) => ({
      ...call,
      state: state === "running" ? "unfinished" : state,
    })),
    messages,
    ...(reply && { reply }),
  };
}

/** Tells from how and when the task ended whether its history has expired or lacks its end. */
export async function readTaskHistory({
  status,
  endedAt,
  history,
}: Pick<TaskView, "status" | "endedAt"> & Required<Pick<TaskView, "history">>): Promise<ChildHistory> {
  const saved = await readChildHistory(history.file);
  if (saved.state === "complete" && status === "completed" && saved.reply?.isBrokenOff !== false) {
    return { ...saved, state: "incomplete" };
  }
  if (saved.state !== "missing") return saved;
  // The first tool call reports broken settings.
  const { retentionDays } = (await loadConfig({ agentDir: getAgentDir() }).catch(() => DEFAULT_CONFIG)).history;
  return (endedAt ?? history.startedAt) < expiryCutoff(retentionDays) ? { ...saved, state: "expired" } : saved;
}
