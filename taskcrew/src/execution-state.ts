import { argumentsText, describeTool } from "./activity.js";
import type { MessageUsage, SubagentEvent, ToolOutcome } from "./events.js";
import type { LastTool, ThinkingLevel, ToolActivity, Usage } from "./types.js";

type AssistantMessage = Extract<SubagentEvent, { type: "assistant_message" }>;

type Phase = "running" | "ended" | "settled";

type ToolEvent = Extract<SubagentEvent, { type: "tool_start" | "tool_end" }>;

type Tool = ToolActivity & {
  id: string;
  number: number;
  place: string;
  /** Set for calls that ran at once with the same ID and name, as long as it is not known which of them ended how. */
  isUncertain?: true;
};

export interface ToolLog {
  tools: Tool[];
  /** The number of all calls, also of those that were dropped. */
  count: number;
  /** The same without the calls that other tools made. */
  modelCount: number;
}

interface Attempt {
  message?: AssistantMessage;
  /** Texts of all its completed messages, to compare with the run summary. */
  replies: string[];
  draft: string;
  streaming?: { text: Map<number, string>; usage: MessageUsage } | undefined;
  /** Set by a declared tool call or any tool activity, until a later complete reply arrives. */
  awaitsReply: boolean;
  willRetry: boolean;
}

/** The child decides how many tools it runs, so only the newest ones and those that still run are kept. */
const MAX_TOOLS = 50;
/** Longer arguments and results of a tool lose their end. */
const MAX_DETAIL_CHARS = 20_000;

const newAttempt = (): Attempt => ({ replies: [], draft: "", awaitsReply: false, willRetry: false });

export const cut = (text: string) =>
  text.length > MAX_DETAIL_CHARS ? `${text.slice(0, MAX_DETAIL_CHARS)}\n… (the rest was not kept)` : text;

export const newToolLog = (): ToolLog => ({ tools: [], count: 0, modelCount: 0 });

const isRunning = ({ state }: Tool) => state === "running";

/** The ID of a call by another tool ends with its place among the calls of that tool. */
function nextPlace(log: ToolLog, { id, parentId }: ToolEvent): string {
  if (parentId === undefined) return String(++log.modelCount);
  const caller = log.tools.find((tool) => tool.id === parentId && isRunning(tool));
  return (caller?.place ?? parentId) + id.slice(id.lastIndexOf("/"));
}

const describeOutcome = ({ isError, result, durationMs }: ToolOutcome) => ({
  state: isError ? ("failed" as const) : ("done" as const),
  ...(result && { result: cut(result) }),
  ...(durationMs !== undefined && { durationMs }),
});

interface Observation {
  observedAt?: number | undefined;
  /** Set if the outcomes of calls with the same ID and name come in the order in which these started. */
  isInOrder?: boolean;
}

/** Adds a call, or the outcome of one that is there already, and returns that call. */
export function recordTool(log: ToolLog, event: ToolEvent, { observedAt, isInOrder = false }: Observation = {}): Tool {
  const { tools } = log;
  const { id, name } = event;
  if (event.type === "tool_start") {
    const label = describeTool(name, event.args);
    const args = cut(argumentsText(event.args));
    const started: Tool = {
      id,
      name,
      state: "running",
      number: ++log.count,
      place: nextPlace(log, event),
      ...(label && { label }),
      ...(args && { args }),
      ...(observedAt !== undefined && { startedAt: observedAt }),
    };
    tools.push(started);
    return started;
  }
  const outcome = { ...describeOutcome(event), ...(observedAt !== undefined && { endedAt: observedAt }) };
  // Providers can repeat an ID, even among tools that run at once.
  const running = tools.filter((other) => other.id === id && other.name === name && isRunning(other));
  const [tool] = running;
  if (!tool) {
    const ended: Tool = { id, name, number: ++log.count, place: nextPlace(log, event), ...outcome };
    tools.push(ended);
    return ended;
  }
  if (isInOrder || (running.length === 1 && !tool.isUncertain)) return Object.assign(tool, outcome);
  tool.state = outcome.state;
  for (const other of running) {
    other.isUncertain = true;
    delete other.startedAt;
  }
  return tool;
}

const noUsage: MessageUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: 0 };

const isZero = (usage: MessageUsage) => Object.values(usage).every((value) => value === 0);

const isComplete = ({ text, stopReason }: AssistantMessage) => stopReason === "stop" && text.trim() !== "";

function addUsage(total: Usage, delta: MessageUsage): Usage {
  total.input += delta.input;
  total.output += delta.output;
  total.cacheRead += delta.cacheRead;
  total.cacheWrite += delta.cacheWrite;
  total.cost += delta.cost;
  return total;
}

/** Follows pi's events attempt by attempt, so only the latest settled attempt can supply a reply. */
export function createExecutionState() {
  const total: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 };
  let phase: Phase = "running";
  let attempt = newAttempt();
  let aborted = false;
  let protocolError: string | undefined;
  let reportedThinkingLevel: ThinkingLevel | undefined;
  /** Only those of the latest attempt can be running. */
  const log = newToolLog();
  let lastTool: LastTool | undefined;
  /** The numbers of the model's calls without a result, by their ID and name. */
  const awaitedResults = new Map<string, number[]>();
  const callKey = ({ id, name }: Pick<Tool, "id" | "name">) => JSON.stringify([id, name]);

  // Content indexes come from the child, so they key a map rather than size an array.
  const streamedText = () =>
    [...(attempt.streaming?.text ?? [])]
      .sort(([a], [b]) => a - b)
      .map(([, text]) => text)
      .join("");

  function trackTool(event: ToolEvent, observedAt?: number) {
    const { name, state, label, isUncertain } = recordTool(log, event, { observedAt });
    if (event.type === "tool_end") lastTool = { name, state, ...(label && !isUncertain && { label }) };
    else if (event.parentId === undefined) {
      const key = callKey(event);
      awaitedResults.set(key, [...(awaitedResults.get(key) ?? []), log.count]);
    }
    log.tools = log.tools.filter((tool) => isRunning(tool) || tool.number > log.count - MAX_TOOLS);
  }

  /** Pi reports the results in the order of the calls, so they tell what the ends of the calls left uncertain. */
  function settleTool(outcome: ToolOutcome) {
    const number = awaitedResults.get(callKey(outcome))?.shift();
    const tool = log.tools.find((other) => other.number === number);
    if (!tool?.isUncertain) return;
    Object.assign(tool, describeOutcome(outcome));
    delete tool.isUncertain;
  }

  function startAttempt() {
    if (attempt.streaming) addUsage(total, attempt.streaming.usage);
    attempt = newAttempt();
    awaitedResults.clear();
    log.tools = log.tools.filter((tool) => !isRunning(tool));
    phase = "running";
  }

  /** Replies can be equal, so the latest one follows the tool only if more like it arrived than came before the tool. */
  function isLatestAfterTool({ beforeTool, afterTool }: { beforeTool: string[]; afterTool: string[] }): boolean {
    const text = attempt.message?.text;
    const countIn = (texts: string[]) => texts.filter((other) => other === text).length;
    return countIn(afterTool) > 0 && countIn(attempt.replies) > countIn(beforeTool);
  }

  return {
    /** Tool calls have no times unless it is known when the events were observed. */
    apply(events: SubagentEvent[], observedAt?: number): void {
      for (const event of events) {
        switch (event.type) {
          case "malformed":
            // Without the event itself, which can hold private reasoning.
            protocolError ??= "pi emitted a malformed JSON event";
            break;
          case "tool_start":
          case "tool_update":
          case "tool_end":
          case "tool_result":
            if (phase !== "running") startAttempt();
            attempt.awaitsReply = true;
            if (event.type === "tool_start" || event.type === "tool_end") trackTool(event, observedAt);
            else if (event.type === "tool_result" && event.outcome) settleTool(event.outcome);
            break;
          case "agent_start":
            startAttempt();
            break;
          case "turn_start":
            if (phase !== "running") startAttempt();
            else if (attempt.message) attempt.awaitsReply = true;
            break;
          case "agent_settled":
            if (phase !== "ended") protocolError ??= "pi settled a run that had not ended";
            phase = "settled";
            aborted = event.aborted;
            break;
          default:
            if (phase !== "running") startAttempt();
            if (event.type === "assistant_start") {
              if (attempt.streaming) addUsage(total, attempt.streaming.usage);
              const text = (event.text ?? []).flatMap((value, index): [number, string][] =>
                value ? [[index, value]] : [],
              );
              attempt.streaming = { text: new Map(text), usage: event.usage ?? noUsage };
            } else if (event.type === "assistant_update") {
              const streaming = (attempt.streaming ??= { text: new Map(), usage: event.usage });
              // Cumulative usage never drops, so an update that reports none (an error's) keeps what was streamed.
              if (!isZero(event.usage)) streaming.usage = event.usage;
              if (event.text) {
                const { index, value, replace } = event.text;
                streaming.text.set(index, replace ? value : (streaming.text.get(index) ?? "") + value);
              }
            } else if (event.type === "assistant_message") {
              // A final error can report zero usage for a response that streamed some.
              const { streaming } = attempt;
              addUsage(total, streaming && isZero(event.usage) ? streaming.usage : event.usage).turns++;
              attempt.draft = event.text || streamedText() || attempt.draft;
              attempt.message = event;
              attempt.replies.push(event.text);
              reportedThinkingLevel = event.thinkingLevel ?? reportedThinkingLevel;
              attempt.awaitsReply = event.requestsTool === true || (attempt.awaitsReply && !isComplete(event));
              attempt.streaming = undefined;
            } else {
              if (event.replies && !isLatestAfterTool(event.replies)) attempt.awaitsReply = true;
              attempt.willRetry = event.willRetry;
              phase = "ended";
            }
        }
      }
    },

    /** The newest calls and all that run, or only the newest finished ones once the child is gone. */
    tools({ isOver = false } = {}): ToolActivity[] {
      return log.tools
        .filter((tool) => !isOver || !isRunning(tool))
        .map(({ id: _id, number, place, isUncertain, name, state, ...details }, index) => ({
          name,
          state,
          ...(!isUncertain && details),
          ...(number !== index + 1 && { number }),
          ...(place !== String(number) && { place }),
        }));
    },

    /** Also of those that were dropped. */
    toolCount: () => log.count,

    /** The one that was the last to end, also if it was dropped. */
    lastTool: () => lastTool,

    usage(): Usage {
      return attempt.streaming ? addUsage({ ...total }, attempt.streaming.usage) : { ...total };
    },

    /** The level of the latest response that names one. */
    reportedThinkingLevel: () => reportedThinkingLevel,

    /** Text of the latest attempt, whether or not it completed. */
    partialText(): string | undefined {
      return streamedText() || attempt.draft || undefined;
    },

    result(): { output: string } | { error: string } {
      const { message } = attempt;
      if (protocolError !== undefined) return { error: protocolError };
      if (phase !== "settled") return { error: "pi ended before agent_settled; the event stream is incomplete" };
      if (aborted) return { error: "pi aborted the run" };
      if (attempt.streaming) return { error: "pi settled while a reply was still streaming; the reply is incomplete" };
      if (log.tools.some(isRunning)) {
        return { error: "pi settled while a tool call was unfinished; the reply is incomplete" };
      }
      if (message?.stopReason === "error" || message?.stopReason === "aborted") {
        return { error: `Model error: ${message.errorMessage ?? message.stopReason}` };
      }
      if (attempt.awaitsReply) {
        return {
          error: "pi settled before a complete reply followed its tool call or new turn; the reply is incomplete",
        };
      }
      if (attempt.willRetry) return { error: "pi settled without the retry it announced; the reply is incomplete" };
      if (message && message.stopReason !== "stop") {
        return { error: `The final reply is incomplete (stop reason: ${message.stopReason ?? "missing"})` };
      }
      if (!message?.text.trim()) return { error: "pi returned an empty reply" };
      return { output: message.text };
    },
  };
}
