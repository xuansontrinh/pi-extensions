import { StringDecoder } from "node:string_decoder";
import { THINKING_LEVELS, type ThinkingLevel } from "./types.js";

export interface MessageUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  cost: number;
}

export interface ToolOutcome {
  id: string;
  name: string;
  isError: boolean;
  result?: string;
  /** Only for a saved call, because the parent times the others itself. */
  durationMs?: number;
}

export type SubagentEvent =
  /** `parentId` is that of the call by the tool that made this one, unless the model did. */
  | { type: "tool_start"; id: string; name: string; args: unknown; parentId?: string }
  | { type: "tool_update"; id: string; name: string }
  | ({ type: "tool_end"; parentId?: string } & ToolOutcome)
  /** Only the final message of a result has the outcome. */
  | { type: "tool_result"; outcome?: ToolOutcome }
  | {
      type: "assistant_message";
      text: string;
      /** Set when the message declares a tool call, so it is not a final answer. */
      requestsTool?: true;
      model?: string;
      thinkingLevel?: ThinkingLevel;
      stopReason?: string;
      errorMessage?: string;
      usage: MessageUsage;
    }
  | {
      type: "assistant_update";
      /** Cumulative usage of the response in progress. */
      usage: MessageUsage;
      text?: { index: number; value: string; replace: boolean };
    }
  | {
      type: "assistant_start";
      /** Text of each content block, when the message already holds some. */
      text?: string[];
      /** Usage the message already reports. */
      usage?: MessageUsage;
    }
  | { type: "agent_start" }
  | { type: "turn_start" }
  | {
      type: "agent_end";
      willRetry: boolean;
      /** Texts of the replies around the last tool result, when the run summary holds one. */
      replies?: { beforeTool: string[]; afterTool: string[] };
    }
  | { type: "agent_settled"; aborted: boolean }
  | { type: "malformed"; line: string };

type Json = Record<string, any>;

export const isRecord = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const TOKEN_FIELDS = [
  "input",
  "output",
  "cacheRead",
  "cacheWrite",
  "cacheWrite1h",
  "reasoning",
  "imageOutput",
  "totalTokens",
];
const COST_FIELDS = ["input", "output", "cacheRead", "cacheWrite", "total"];

/** A missing field counts as zero; a present one must be a finite, non-negative number. */
export const isCount = (value: unknown) =>
  value === undefined || (typeof value === "number" && Number.isFinite(value) && value >= 0);

function usageOf(usage: unknown): MessageUsage | undefined {
  if (!isRecord(usage)) return undefined;
  const cost = usage.cost === undefined ? {} : usage.cost;
  if (!isRecord(cost)) return undefined;
  if (!TOKEN_FIELDS.every((field) => isCount(usage[field])) || !COST_FIELDS.every((field) => isCount(cost[field]))) {
    return undefined;
  }
  return {
    input: usage.input ?? 0,
    output: usage.output ?? 0,
    cacheRead: usage.cacheRead ?? 0,
    cacheWrite: usage.cacheWrite ?? 0,
    totalTokens: usage.totalTokens ?? 0,
    cost: cost.total ?? 0,
  };
}

const isTextBlock = (part: unknown) => isRecord(part) && part.type === "text" && typeof part.text === "string";

const isMediaBlock = (part: unknown) =>
  isTextBlock(part) ||
  (isRecord(part) && part.type === "image" && typeof part.data === "string" && typeof part.mimeType === "string");

const isMediaContent = (content: unknown) => Array.isArray(content) && content.every(isMediaBlock);

/** For display only, so a result of another shape is left out rather than malformed. */
export function resultText(result: unknown): string | undefined {
  if (!isRecord(result) || !isMediaContent(result.content)) return undefined;
  return result.content.map((part: Json) => (part.type === "text" ? part.text : "[image]")).join("\n");
}

const hasTextOrMedia = ({ content }: Json) => typeof content === "string" || isMediaContent(content);

export const isToolResult = (message: unknown) =>
  isRecord(message) &&
  message.role === "toolResult" &&
  typeof message.toolCallId === "string" &&
  typeof message.toolName === "string" &&
  typeof message.isError === "boolean" &&
  typeof message.timestamp === "number" &&
  isMediaContent(message.content) &&
  (message.usage === undefined || usageOf(message.usage) !== undefined);

/** The outcome that a valid tool result message tells. */
export function outcomeOf(message: Json): ToolOutcome {
  const result = resultText(message);
  return { id: message.toolCallId, name: message.toolName, isError: message.isError, ...(result && { result }) };
}

export function isContentBlock(part: unknown): part is Json {
  if (!isRecord(part)) return false;
  switch (part.type) {
    case "text":
      return typeof part.text === "string";
    case "thinking":
      return typeof part.thinking === "string";
    case "toolCall":
      return typeof part.id === "string" && typeof part.name === "string" && isRecord(part.arguments);
    default:
      return false;
  }
}

function blockTexts(content: unknown): string[] | undefined {
  if (!Array.isArray(content) || !content.every(isContentBlock)) return undefined;
  return content.map((part) => (part.type === "text" ? part.text : ""));
}

const textOf = (content: unknown) => blockTexts(content)?.join("");

export const isOptionalString = (value: unknown) => value === undefined || typeof value === "string";

/** Completion fields of a finished assistant message, whether it ends the run or arrives in a nested update. */
const hasCompletionFields = ({ stopReason, errorMessage }: Json) =>
  isOptionalString(stopReason) && isOptionalString(errorMessage);

const isAssistantMessage = (message: unknown) =>
  isRecord(message) &&
  message.role === "assistant" &&
  textOf(message.content) !== undefined &&
  usageOf(message.usage) !== undefined &&
  hasCompletionFields(message);

/** Rules of the known roles; any other role is custom and is not inspected. */
const MESSAGE_RULES: Record<string, (message: Json) => boolean> = {
  assistant: isAssistantMessage,
  system: ({ content }) => typeof content === "string" || (Array.isArray(content) && content.every(isTextBlock)),
  user: hasTextOrMedia,
  custom: hasTextOrMedia,
  toolResult: isToolResult,
};

function isMessage(message: unknown): message is Json {
  if (!isRecord(message) || typeof message.role !== "string" || message.role === "") return false;
  return !Object.hasOwn(MESSAGE_RULES, message.role) || MESSAGE_RULES[message.role]!(message);
}

function assistantMessage(message: Json, line: string): SubagentEvent {
  const text = textOf(message.content);
  const usage = usageOf(message.usage);
  if (text === undefined || !usage || !hasCompletionFields(message)) return { type: "malformed", line };
  const requestsTool = (message.content as Json[]).some((part) => part.type === "toolCall");
  return {
    type: "assistant_message",
    text,
    ...(requestsTool && { requestsTool }),
    ...(typeof message.model === "string" && { model: message.model }),
    ...(THINKING_LEVELS.includes(message.thinkingLevel) && { thinkingLevel: message.thinkingLevel }),
    ...(message.stopReason !== undefined && { stopReason: message.stopReason }),
    ...(message.errorMessage !== undefined && { errorMessage: message.errorMessage }),
    usage,
  };
}

const hasIndex = (update: Json) => Number.isSafeInteger(update.contentIndex) && update.contentIndex >= 0;
const hasDelta = (update: Json) => hasIndex(update) && typeof update.delta === "string";
const hasContent = (update: Json) => hasIndex(update) && typeof update.content === "string";

/** What each nested update type must carry; a type not listed is unknown and is ignored. */
const UPDATE_RULES: Record<string, (update: Json) => boolean> = {
  start: () => true,
  text_start: hasIndex,
  text_delta: hasDelta,
  text_end: hasContent,
  thinking_start: hasIndex,
  thinking_delta: hasDelta,
  thinking_end: hasContent,
  toolcall_start: (update) => hasIndex(update) && typeof update.id === "string" && typeof update.toolName === "string",
  toolcall_delta: hasDelta,
  toolcall_end: (update) => hasIndex(update) && isContentBlock(update.toolCall) && update.toolCall.type === "toolCall",
  done: (update) => typeof update.reason === "string" && isAssistantMessage(update.message),
  error: (update) => typeof update.reason === "string" && isAssistantMessage(update.error),
};

function assistantUpdate(event: Json, line: string): SubagentEvent | undefined {
  const usage = usageOf(event.usage);
  const update = event.assistantMessageEvent;
  if (!usage || !isRecord(update) || typeof update.type !== "string") return { type: "malformed", line };
  if (!Object.hasOwn(UPDATE_RULES, update.type)) return undefined;
  if (!UPDATE_RULES[update.type]?.(update)) return { type: "malformed", line };

  if (update.type === "text_delta") {
    return {
      type: "assistant_update",
      usage,
      text: { index: update.contentIndex, value: update.delta, replace: false },
    };
  }
  if (update.type === "text_end") {
    return {
      type: "assistant_update",
      usage,
      text: { index: update.contentIndex, value: update.content, replace: true },
    };
  }
  return { type: "assistant_update", usage };
}

function agentEnd({ messages, willRetry }: Json, line: string): SubagentEvent {
  if (!Array.isArray(messages) || !messages.every(isMessage) || typeof willRetry !== "boolean") {
    return { type: "malformed", line };
  }
  const lastResult = messages.findLastIndex(({ role }) => role === "toolResult");
  if (lastResult < 0) return { type: "agent_end", willRetry };
  const textsIn = (part: Json[]) =>
    part.flatMap(({ role, content }) => (role === "assistant" ? [textOf(content)!] : []));
  const replies = {
    beforeTool: textsIn(messages.slice(0, lastResult)),
    afterTool: textsIn(messages.slice(lastResult)),
  };
  return { type: "agent_end", willRetry, replies };
}

function toEvent(line: string, observe?: (record: Json) => void): SubagentEvent | undefined {
  let event: unknown;
  try {
    event = JSON.parse(line);
  } catch {
    return { type: "malformed", line };
  }
  if (!isRecord(event) || typeof event.type !== "string") return { type: "malformed", line };

  observe?.(event);
  switch (event.type) {
    case "tool_execution_start":
    case "tool_execution_update":
    case "tool_execution_end": {
      const { toolCallId: id, toolName: name, parentToolCallId: parentId } = event;
      if (typeof id !== "string" || typeof name !== "string") return { type: "malformed", line };
      if (event.type === "tool_execution_update") return { type: "tool_update", id, name };
      const parent = typeof parentId === "string" && { parentId };
      if (event.type === "tool_execution_start") return { type: "tool_start", id, name, args: event.args, ...parent };
      if (typeof event.isError !== "boolean") return { type: "malformed", line };
      const result = resultText(event.result);
      return { type: "tool_end", id, name, isError: event.isError, ...(result && { result }), ...parent };
    }
    case "message_update":
      return assistantUpdate(event, line);
    case "message_start":
    case "message_end": {
      const { message } = event;
      if (!isRecord(message) || message.role !== "assistant") {
        if (!isMessage(message)) return { type: "malformed", line };
        if (message.role !== "toolResult") return undefined;
        return { type: "tool_result", ...(event.type === "message_end" && { outcome: outcomeOf(message) }) };
      }
      if (event.type === "message_end") return assistantMessage(message, line);
      const text = blockTexts(message.content);
      const usage = message.usage === undefined ? undefined : usageOf(message.usage);
      if (text === undefined || (message.usage !== undefined && !usage) || !hasCompletionFields(message)) {
        return { type: "malformed", line };
      }
      return {
        type: "assistant_start",
        ...(text.some(Boolean) && { text }),
        ...(usage && { usage }),
      };
    }
    case "agent_start":
      return { type: "agent_start" };
    case "turn_start":
      return { type: "turn_start" };
    case "turn_end": {
      const { message, toolResults } = event;
      if (!isAssistantMessage(message) || !Array.isArray(toolResults) || !toolResults.every(isToolResult)) {
        return { type: "malformed", line };
      }
      return toolResults.length > 0 ? { type: "tool_result" } : undefined;
    }
    case "agent_end":
      return agentEnd(event, line);
    case "agent_settled":
      return typeof event.aborted === "boolean"
        ? { type: "agent_settled", aborted: event.aborted }
        : { type: "malformed", line };
    default:
      return undefined;
  }
}

export function createEventParser(observe?: (record: Json) => void) {
  const decoder = new StringDecoder("utf8");
  let pending = "";

  function parseLines(lines: string[]): SubagentEvent[] {
    return lines.flatMap((line) => {
      const trimmed = line.endsWith("\r") ? line.slice(0, -1) : line;
      const event = trimmed === "" ? undefined : toEvent(trimmed, observe);
      return event ? [event] : [];
    });
  }

  return {
    write(chunk: Uint8Array): SubagentEvent[] {
      // Split only the new text, so a long line arriving in many chunks is not rescanned per chunk.
      const [head = "", ...rest] = decoder.write(chunk).split("\n");
      const lines = [pending + head, ...rest];
      pending = lines.pop() ?? "";
      return parseLines(lines);
    },
    end(): SubagentEvent[] {
      const lines = [pending + decoder.end()];
      pending = "";
      return parseLines(lines);
    },
  };
}
