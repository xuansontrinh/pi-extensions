import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { isRecord } from "./events.js";
import { MAX_VIEW_CHARS, type TaskResult, type TaskView } from "./renderer.js";
import { SUBAGENT_TOOL } from "./tool.js";
import { emptyUsage } from "./types.js";
import {
  digestOf,
  FINAL_STATUSES,
  finalizedCall,
  isTaskNumber,
  listIn,
  outcomesOf,
  readCall,
  readStartedTask,
  REPLY_WITHHELD,
  tryRead,
  valueIn,
  verifiedCompletion,
  verifyCall,
  type CallDetails,
  type CallResult,
} from "./verification.js";

/**
 * The entry that shows the results of one parent turn as a group. It holds the IDs of the entries in which Pi saved the
 * finalized replies.
 */
export const GROUP_ENTRY = "subagent-results";

/**
 * The entry that tells how a call ended, whatever other extensions make of its result. It has to be saved before the
 * reply, so that it is there wherever the reply is.
 */
export const OUTCOMES_ENTRY = "subagent-outcomes";

/**
 * The entry that links a task to the file in which its child saves its session. It is saved before the child starts, so
 * that it is there even if Pi is killed while the task runs.
 */
export const HISTORY_ENTRY = "subagent-history";

/** The entry that keeps the numbers of a call's tasks from being given again if Pi is killed before they end. */
export const NUMBERS_ENTRY = "subagent-numbers";

export const COMPLETION_MESSAGE = "taskcrew:completion";
export const COMPLETION_ENTRY = "taskcrew:completion-evidence";

const NOT_RECORDED = "How this task ended was not recorded. Pi may have stopped before it could save the outcome.";

/** Which call this is. Its own ID does not tell, because a provider can repeat it even within a turn. */
export interface CallPlace {
  /** The entry in which Pi saved the parent's reply that made the call. */
  replyId: string;
  /** The position among all tool calls of that reply. Pi saves one result for each of them, in the same order. */
  position: number;
}

/** Saved as the numbers entry. */
export interface CallNumbers {
  /** Missing for a call by another tool. */
  place: CallPlace | undefined;
  numbers: number[];
}

/** A call by another tool has no place, because it has no result in the conversation. */
export interface CallOutcomes<Place extends CallPlace | undefined = CallPlace> {
  place: Place;
  outcomes: CallDetails;
  /** Tells whether the entry is still as it was saved. */
  digest: string;
}

export interface CrewCompletionEvidence {
  block: number;
  isError: boolean;
  record: CallOutcomes;
}

export interface CompletionStatus {
  kind: "agent" | "shell";
  number: number;
  status: (typeof FINAL_STATUSES)[number];
}

export const completionStatusText = ({ kind, number, status }: CompletionStatus) =>
  `${kind === "shell" ? "Command" : "Crew task"} #${number} ${status}`;

export interface CompletionRecord {
  contentDigest: string;
  statuses: CompletionStatus[];
  crew: CrewCompletionEvidence[];
}

type Session = ExtensionContext["sessionManager"];
type CompletionEntry = Extract<SessionEntry, { type: "custom_message" }>;

interface SavedCompletion {
  entry: CompletionEntry;
  evidence: { id: string; record?: CompletionRecord } | undefined;
  verified: boolean;
}

export function completionEntries(branch: SessionEntry[]): SavedCompletion[] {
  const completions: SavedCompletion[] = [];
  const edits = new Map(
    branch.flatMap((entry) => (entry.type === "context_edit" ? [[entry.targetId, entry.replacement] as const] : [])),
  );
  let evidence: SavedCompletion["evidence"];
  for (const entry of branch) {
    if (entry.type === "custom" && entry.customType === COMPLETION_ENTRY) {
      const record = valueIn(entry.data, "record");
      const statuses = listIn(record, "statuses");
      const valid = tryRead(
        () =>
          typeof valueIn(record, "contentDigest") === "string" &&
          Array.isArray(valueIn(record, "crew")) &&
          statuses?.every(
            (status) =>
              isRecord(status) &&
              isTaskNumber(status.number) &&
              (status.kind === "agent" || status.kind === "shell") &&
              FINAL_STATUSES.includes(status.status),
          ) &&
          valueIn(entry.data, "digest") === digestOf(record),
      );
      evidence = { id: entry.id, ...(valid && { record: record as CompletionRecord }) };
    } else if (
      entry.type === "custom_message" &&
      (entry.customType === COMPLETION_MESSAGE || (evidence && entry.details === evidence.id))
    ) {
      // The branch order pairs the evidence even when a message hook removes its reference.
      const edit = edits.get(entry.id);
      const verified =
        matchesCompletion(entry, evidence) &&
        (edit === undefined || (edit !== null && matchesCompletion({ ...entry, content: edit.content }, evidence)));
      completions.push({ entry, evidence, verified });
      evidence = undefined;
    } else if (entry.type === "message" && entry.message.role !== "system") {
      evidence = undefined;
    }
  }
  return completions;
}

export const matchesCompletion = (
  { customType, content, details }: Pick<CompletionEntry, "customType" | "details"> & { content: unknown },
  evidence: SavedCompletion["evidence"],
) =>
  customType === COMPLETION_MESSAGE &&
  evidence?.record !== undefined &&
  details === evidence.id &&
  tryRead(() => digestOf(content)) === evidence.record.contentDigest;

export interface TaskOrigin {
  sessionId: string;
  entryId: string;
}

export function taskOrigin(session: Session): TaskOrigin | undefined {
  const entryId = session.getLeafId();
  if (entryId) return { sessionId: session.getSessionId(), entryId };
}

export const onTaskOrigin = ({ sessionId, entryId }: TaskOrigin, session: Session) =>
  sessionId === session.getSessionId() && session.getBranch().some(({ id }) => id === entryId);

const parentReplyIn = (entry: SessionEntry) =>
  entry.type === "message" && entry.message.role === "assistant" ? entry.message : undefined;

/** The parent's latest reply is saved by the time its calls start. */
export const latestReplyId = (session: Session): string => session.getBranch().findLast(parentReplyIn)!.id;

/** A parent's reply and everything that Pi saved after it, up to the next reply. */
interface Turn {
  replyId: string;
  calls: { id: string; name: string; arguments: Record<string, unknown> }[];
  entries: SessionEntry[];
}

function turnsOf(branch: SessionEntry[]): Turn[] {
  const turns: Turn[] = [];
  for (const entry of branch) {
    const reply = parentReplyIn(entry);
    if (reply) {
      const calls = reply.content.filter((block) => block.type === "toolCall");
      turns.push({ replyId: entry.id, calls, entries: [] });
    } else turns.at(-1)?.entries.push(entry);
  }
  return turns;
}

/** The results of the subagent calls. The call tells which these are, because other extensions can rename a result. */
const resultsIn = ({ calls, entries }: Turn) =>
  entries
    .flatMap((entry) =>
      entry.type === "message" && entry.message.role === "toolResult" ? [{ id: entry.id, message: entry.message }] : [],
    )
    .map((result, position) => ({ ...result, position }))
    .filter(({ position }) => calls[position]?.name === SUBAGENT_TOOL.name);

export const describeOutcomes = <Place extends CallPlace | undefined>(
  place: Place,
  outcomes: CallDetails,
): CallOutcomes<Place> => ({
  place,
  outcomes,
  digest: digestOf([place, outcomesOf(outcomes)]),
});

const isPlace = (value: unknown, { replyId, position }: CallPlace) =>
  valueIn(value, "replyId") === replyId && valueIn(value, "position") === position;

const isRecordEntry = (entry: SessionEntry) => entry.type === "custom" && entry.customType === OUTCOMES_ENTRY;

const recordedTasks = (entries: SessionEntry[]) =>
  entries.filter(isRecordEntry).flatMap((entry) => readCall(valueIn(valueIn(entry, "data"), "outcomes"))?.tasks ?? []);

export const describeStart = ({ id, agent, title, task, model, thinkingLevel, history }: TaskView) => ({
  number: Number(id),
  agent,
  title,
  task,
  model,
  thinkingLevel,
  history,
});

const startedTasks = (entries: SessionEntry[]) =>
  entries.flatMap((entry) =>
    entry.type === "custom" && entry.customType === HISTORY_ENTRY
      ? (readStartedTask(valueIn(entry, "data")) ?? [])
      : [],
  );

function readOutcomesAt(data: unknown, place: CallPlace) {
  const call = isPlace(valueIn(data, "place"), place) ? readCall(valueIn(data, "outcomes")) : undefined;
  return call && valueIn(data, "digest") === digestOf([place, call]) ? call : undefined;
}

const recordsOf = (entries: SessionEntry[], place: CallPlace): CallDetails[] =>
  entries.filter(isRecordEntry).flatMap((entry) => readOutcomesAt(valueIn(entry, "data"), place) ?? []);

/** The numbers that calls gave their tasks when these were queued. */
const givenNumbers = (entries: SessionEntry[]) =>
  entries.flatMap((entry) => {
    if (entry.type !== "custom" || entry.customType !== NUMBERS_ENTRY) return [];
    const data = valueIn(entry, "data");
    const numbers = listIn(data, "numbers");
    return numbers?.every(isTaskNumber) ? [{ place: valueIn(data, "place"), numbers }] : [];
  });

/** The task numbers of each call, with the arguments that tell which row Pi drew for it. */
export const recordedNumbers = (session: Session) =>
  turnsOf(session.getBranch()).flatMap(({ replyId, calls, entries }) => {
    const given = givenNumbers(entries);
    return calls.flatMap((call, position) => {
      const args = valueIn(call, "arguments");
      if (!isRecord(args)) return [];
      const place = { replyId, position };
      const [record] = recordsOf(entries, place);
      if (record) return [{ args, numbers: record.tasks.map(({ number }) => number) }];
      const numbers = given.find((other) => isPlace(other.place, place))?.numbers;
      return numbers?.length === (listIn(args, "tasks") ?? [args]).length ? [{ args, numbers }] : [];
    });
  });

/** Counts the tasks of every branch, so that no two tasks of a session share a number. */
export function lastTaskNumber(session: Session): number {
  const entries = session.getEntries();
  const numbers = [
    ...[...recordedTasks(entries), ...startedTasks(entries)].map(({ number = 0 }) => number),
    ...givenNumbers(entries).flatMap((given) => given.numbers),
  ];
  return numbers.reduce((last, number) => Math.max(last, number), 0);
}

/** How many of the turns the groups among the entries show. */
function countShown(turns: Turn[], entries: SessionEntry[]): number {
  const grouped = new Set<unknown>(
    entries.flatMap((entry) =>
      entry.type === "custom" && entry.customType === GROUP_ENTRY ? (listIn(entry, "data") ?? []) : [],
    ),
  );
  return turns.findLastIndex((turn) => resultsIn(turn).some(({ id }) => grouped.has(id))) + 1;
}

/**
 * The turns that a group entry shows: its own and those before it whose entries were lost or follow later. Showing them
 * here keeps the turns in order, and nothing that is saved later changes what is already on screen.
 */
export function shownTurns(session: Session, group: SessionEntry): Turn[] {
  const turns = turnsOf(session.getBranch());
  const entries = session.buildContextEntries();
  const ids = entries.map(({ id }) => id);
  const position = ids.indexOf(group.id);
  if (position < 0) return [];
  // A group can outlast its summarized turn, because Pi also keeps the custom entries right before the first kept message.
  const isInContext = (turn: Turn) => resultsIn(turn).some(({ id }) => ids.includes(id));
  return turns.slice(countShown(turns, entries.slice(0, position)), countShown(turns, [group])).filter(isInContext);
}

/** All results of a turn, whichever of them its group entry lists. */
export const savedResults = (turn: Turn): CallResult[] =>
  resultsIn(turn).map(({ message, position }) => {
    const place: CallPlace = { replyId: turn.replyId, position };
    return verifyCall(message, {
      records: recordsOf(turn.entries, place),
      hasOwnDetails: isPlace(valueIn(valueIn(message, "details"), "place"), place),
      request: valueIn(turn.calls[position], "arguments"),
    });
  });

/** The results of the subagent calls of the parent's latest reply, in the order of the calls. */
export const latestResults = (session: Session): CallResult[] =>
  turnsOf(session.getBranch()).slice(-1).flatMap(savedResults);

export function completionCrew(branch: SessionEntry[], { entry, evidence, verified }: SavedCompletion) {
  const legacy = evidence === undefined && Array.isArray(entry.details);
  const records = legacy ? listIn(entry, "details") : evidence?.record?.crew;
  if (!records?.length) return [];
  const numbers = givenNumbers(branch);
  const content = listIn(entry, "content");
  const allowReply =
    verified || (legacy && !branch.some((other) => other.type === "context_edit" && other.targetId === entry.id));
  return records.flatMap<{ tasks: TaskResult[]; text: string | undefined }>((evidence) => {
    const record = valueIn(evidence, "record");
    const place = valueIn(record, "place");
    const replyId = valueIn(place, "replyId");
    const position = valueIn(place, "position");
    if (typeof replyId !== "string" || typeof position !== "number") return [];
    const call = readOutcomesAt(record, { replyId, position });
    const given = numbers.find((other) => isPlace(other.place, { replyId, position }))?.numbers;
    if (
      !call ||
      call.tasks.length !== given?.length ||
      !call.tasks.every(({ number }, index) => number === given[index])
    )
      return [];
    const block = valueIn(evidence, "block");
    const isError = valueIn(evidence, "isError");
    const part = typeof block === "number" ? content?.[block] : undefined;
    const text = valueIn(part, "text");
    if (allowReply && valueIn(part, "type") === "text" && typeof text === "string" && typeof isError === "boolean") {
      const tasks = verifiedCompletion(call, { content: [{ type: "text", text }], isError });
      if (tasks) return [{ tasks, text }];
    }
    return [{ tasks: call.tasks, text: undefined }];
  });
}

/** The tasks of the current branch whose children saved their sessions, with what the parent's session tells of them. */
export function savedTasks(session: Session): TaskView[] {
  const branch = session.getBranch();
  const recorded = recordedTasks(branch);
  const replied = turnsOf(branch)
    .flatMap(savedResults)
    .flatMap((result) => finalizedCall(result).tasks);
  const completions = completionEntries(branch).flatMap((completion) => completionCrew(branch, completion));
  const background = new Map(
    completions.flatMap(({ tasks, text }) =>
      tasks.map((task) => [task.number, text === undefined ? { ...task, output: REPLY_WITHHELD } : task] as const),
    ),
  );
  const outcomes = [...replied, ...recorded];
  return startedTasks(branch).map(({ number, ...started }): TaskView => {
    const view = {
      ...started,
      id: String(number),
      kind: "agent" as const,
      mode: "foreground" as const,
      tools: [],
      isRestored: true as const,
    };
    const completion = background.get(number);
    if (completion) return { ...completion, ...view, output: completion.output.slice(-MAX_VIEW_CHARS) };
    const outcome = outcomes.find((task) => task.number === number);
    if (!outcome) return { ...view, status: "unknown", usage: emptyUsage, output: NOT_RECORDED };
    // Only a cancelled task can have ended without a reply and an error.
    const isWithheld = outcome.status !== "cancelled" && !outcome.output && !outcome.error;
    return { ...outcome, ...view, output: isWithheld ? REPLY_WITHHELD : outcome.output.slice(-MAX_VIEW_CHARS) };
  });
}

export function sharesIdWithOtherTool({ calls }: Turn): boolean {
  const otherIds = calls.flatMap(({ id, name }) => (name === SUBAGENT_TOOL.name ? [] : [id]));
  return calls.some(({ id, name }) => name === SUBAGENT_TOOL.name && otherIds.includes(id));
}

/** Whether Pi drew a row from a saved call that ran. Its arguments tell which call that is, because Pi passes them on. */
export const isSavedRun = (session: Session, args: unknown) =>
  session.getEntries().some((entry) => {
    const reply = parentReplyIn(entry);
    return (
      reply &&
      reply.stopReason !== "error" &&
      reply.stopReason !== "aborted" &&
      reply.content.some((block) => block.type === "toolCall" && valueIn(block, "arguments") === args)
    );
  });

export function ungroupedTurns(session: Session): string[][] {
  const entries = session.buildContextEntries();
  const turns = turnsOf(entries);
  return turns
    .slice(countShown(turns, entries))
    .map((turn) => resultsIn(turn).map(({ id }) => id))
    .filter((group) => group.length > 0);
}
