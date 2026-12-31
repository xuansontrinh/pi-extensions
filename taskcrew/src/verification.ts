import { createHash } from "node:crypto";
import { isCount, isOptionalString, isRecord } from "./events.js";
import type { TaskResult, TaskStatus, TaskView } from "./renderer.js";
import { THINKING_LEVELS, type Usage } from "./types.js";

/** What a call saves of itself. The digests tell whether another extension has changed its result since. */
export interface CallDetails {
  /** `none` is a call that ran no task, such as a blocked one. */
  mode: "single" | "parallel" | "none";
  /** With their positions in the request, which tell identical tasks apart if the list is reordered. */
  tasks: (TaskResult & { position: number })[];
  /** `tasks` leaves out the replies and errors, so that it can also be checked in a record, which has none. */
  digest: { content: string; tasks: string; replies: string };
}

type Reply = Pick<TaskResult, "output" | "error">;

export interface VerifiedReply extends Reply {
  completeness: "complete" | "partial" | "unknown";
}

export interface CallResult {
  content: { type: string; text?: string }[];
  /** Missing if it cannot be verified how the tasks ended. */
  details: CallDetails | undefined;
  /** Without details, the replies that the content leaves out but are known to be the original ones. */
  replies?: VerifiedReply[];
  isError: boolean;
}

type Returned = Pick<CallResult, "content" | "isError">;
type Outcomes = Pick<CallDetails, "mode" | "tasks">;

export const FINAL_STATUSES: TaskStatus[] = ["completed", "failed", "cancelled"];
export const REPLY_WITHHELD = "The conversation does not tell reliably what this task replied.";

/** A calling tool can change the reply without saving the original in Pi's transcript. */
export const withholdReply = ({ error: _error, ...task }: TaskView): TaskView => ({
  ...task,
  output: task.status === "cancelled" ? "" : REPLY_WITHHELD,
});

const USAGE_FIELDS: (keyof Usage)[] = ["input", "output", "cacheRead", "cacheWrite", "cost", "turns"];

/** How the content of a call starts if its only task did not complete. */
export const failureHeading = ({ agent, status }: TaskResult) => `Agent "${agent}" ${status}: `;
/** How the content of a call starts if what its tasks returned is over Pi's limits. */
export const TOO_LONG = "The result is ";

/** Another extension can turn a text block into an image that still has the old text. */
const textsOf = (content: CallResult["content"]) =>
  content.flatMap((block) => (block.type === "text" ? [block.text ?? ""] : []));
/** Separate blocks are separate lines, as in Pi's own rows. */
const textOf = (content: CallResult["content"]) => textsOf(content).join("\n");

const withoutReply = (
  {
    agent,
    task,
    model,
    thinkingLevel,
    reportedThinkingLevel,
    usage,
    status,
    startedAt,
    endedAt,
    title,
    number,
  }: TaskResult,
  position: number,
) =>
  ({
    agent,
    task,
    model,
    thinkingLevel,
    reportedThinkingLevel,
    usage: Object.fromEntries(USAGE_FIELDS.map((field) => [field, usage[field]])),
    output: "",
    status,
    startedAt,
    endedAt,
    position,
    // Older sessions have neither, and keep their digests, because a digest leaves out what is undefined.
    title,
    number,
  }) as unknown as CallDetails["tasks"][number];

export const digestOf = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
/** Keeps the texts apart, so that a result whose text was split into several blocks counts as replaced. */
const contentDigest = ({ content, isError }: Returned) => digestOf([...textsOf(content), isError]);
const tasksDigest = ({ mode, tasks }: Outcomes) =>
  digestOf([mode, tasks.map((task) => withoutReply(task, task.position))]);
const repliesDigest = (replies: Reply[]) => digestOf(replies.map(({ output, error }) => [output, error]));

export function describeCall(mode: CallDetails["mode"], results: TaskResult[], returned: Returned): CallDetails {
  const tasks = results.map((task, position) => ({ ...task, position }));
  // A task that completed has no error, so one that was saved with it is stale.
  const replies = tasks.map(({ status, output, error }) =>
    status === "completed" || error === undefined ? { output } : { output, error },
  );
  const digest = {
    content: contentDigest(returned),
    tasks: tasksDigest({ mode, tasks }),
    replies: repliesDigest(replies),
  };
  return { mode, tasks, digest };
}

/** Only the evidence, always in the same order, so that nothing else affects the digest of a record. */
export const outcomesOf = ({ mode, tasks, digest }: CallDetails): CallDetails => ({
  mode,
  tasks: tasks.map((task) => withoutReply(task, task.position)),
  digest: { content: digest.content, tasks: digest.tasks, replies: digest.replies },
});

const isDigest = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);

const isOptionalLevel = (level: any) => [undefined, ...THINKING_LEVELS].includes(level);

export const isTaskNumber = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;

export interface Dispatch {
  numbers: number[];
  background?: boolean;
  command?: string;
}

export function commandHeading(text: string) {
  const match = /^Command #(\d+) (completed|failed|cancelled)(?: \(([^()\n]*)\))?\.(?=\n|$)/.exec(text);
  if (!match) return;
  const [, number, status, meta = ""] = match;
  const code = meta.match(/\bexit code (\d+)$/)?.[1];
  return { number: Number(number), status, meta, exitCode: code === undefined ? undefined : Number(code) };
}

export function commandResultOf(
  { content, details }: Pick<CallResult, "content"> & { details: unknown },
  dispatch: Dispatch | undefined,
) {
  if (dispatch?.numbers.length !== 1) return;
  const number = valueIn(details, "task");
  const status = valueIn(details, "status") as TaskStatus;
  if (!isTaskNumber(number) || dispatch.numbers[0] !== number || !FINAL_STATUSES.includes(status)) return;
  const text = textOf(content);
  const heading = commandHeading(text);
  const exitCode = valueIn(details, "exitCode");
  if (heading && (heading.number !== number || heading.status !== status)) return;
  if (heading?.exitCode !== undefined && exitCode !== undefined && heading.exitCode !== exitCode) return;
  if (status === "completed" && (exitCode ?? heading?.exitCode ?? 0) !== 0) return;
  return { number, name: dispatch.command, status, text };
}

export interface BackgroundReceipt {
  numbers: number[];
  moved: boolean | undefined;
}

export function backgroundReceiptOf(
  { content, details }: Pick<CallResult, "content"> & { details: unknown },
  dispatch: Dispatch | undefined,
): BackgroundReceipt | undefined {
  if (valueIn(details, "background") !== true) return;
  const numbers = receiptNumbers(content, dispatch);
  if (!numbers) return;
  return { numbers, moved: dispatch?.background === undefined ? undefined : !dispatch.background };
}

function singleText(content: CallResult["content"]) {
  const [block] = content;
  if (content.length === 1 && block?.type === "text") return block.text;
}

export const matchesBackgroundReceipt = (result: Returned & { details?: unknown }, originalText: string) =>
  tryRead(
    () =>
      result.isError === false &&
      valueIn(result.details, "background") === true &&
      singleText(result.content) === originalText,
  ) ?? false;

export function receiptNumbers(content: CallResult["content"], dispatch: Dispatch | undefined): number[] | undefined {
  const text = singleText(content);
  if (typeof text !== "string") return;
  const receipt: unknown = tryRead(() => JSON.parse(text));
  if (!isRecord(receipt) || receipt.background !== true || Object.keys(receipt).length !== 2) return;
  const tasks = listIn(receipt, "tasks");
  if (!tasks?.length) return;
  const numbers: number[] = [];
  for (const task of tasks) {
    if (!isRecord(task) || Object.keys(task).length !== 2 || !isTaskNumber(task.number)) return;
    if (task.status !== "running" && task.status !== "queued" && !FINAL_STATUSES.includes(task.status)) return;
    numbers.push(task.number);
  }
  if (dispatch && (dispatch.numbers.length !== numbers.length || numbers.some((n, i) => n !== dispatch.numbers[i])))
    return;
  return numbers;
}

const hasIdentity = ({ agent, task, title, model, thinkingLevel, number }: Record<string, unknown>) =>
  [agent, task].every((text) => typeof text === "string") &&
  [title, model].every(isOptionalString) &&
  isOptionalLevel(thinkingLevel) &&
  (number === undefined || isTaskNumber(number));

const isTask = (task: unknown): task is TaskResult =>
  isRecord(task) &&
  hasIdentity(task) &&
  isOptionalLevel(task.reportedThinkingLevel) &&
  [task.startedAt, task.endedAt].every(isCount) &&
  FINAL_STATUSES.includes(task.status) &&
  isRecord(task.usage) &&
  USAGE_FIELDS.every((field) => task.usage[field] !== undefined && isCount(task.usage[field]));

/** Another extension can put a property that throws in the place of a value. That tells as little as a missing one. */
export function tryRead<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
}

export const valueIn = (saved: unknown, key: string): unknown =>
  tryRead(() => (isRecord(saved) ? saved[key] : undefined));

/** Reads a list by its indexes only, because its methods can have been replaced too. */
export function listIn(saved: unknown, key: string): unknown[] | undefined {
  const list = valueIn(saved, key);
  if (!Array.isArray(list)) return undefined;
  return Array.from({ length: list.length }, (_, index) => tryRead(() => list[index]));
}

/** What is saved of a task when its child is about to save its session. */
export type StartedTask = Pick<TaskView, "agent" | "title" | "task" | "model" | "thinkingLevel"> &
  Required<Pick<TaskView, "history">> & { number: number };

export const readStartedTask = (saved: unknown): StartedTask | undefined =>
  tryRead(() => {
    if (!isRecord(saved) || !hasIdentity(saved) || !isRecord(saved.history)) return undefined;
    const { number, agent, title, task, model, thinkingLevel } = saved;
    const { file, startedAt } = saved.history;
    if (number === undefined || typeof file !== "string" || typeof startedAt !== "number") return undefined;
    return { number, agent, title, task, model, thinkingLevel, history: { file, startedAt } };
  });

/** Each part is read on its own, so that one that cannot be read does not hide what the others say. */
function digestIn(saved: unknown) {
  const digest = valueIn(saved, "digest");
  return {
    content: valueIn(digest, "content"),
    tasks: valueIn(digest, "tasks"),
    replies: valueIn(digest, "replies"),
  };
}

/** Tasks that another extension may have reordered. The only task of a call needs no position to be told apart. */
function inOriginalOrder(tasks: unknown[], count: number): unknown[] {
  if (count === 1 && tasks.length === 1) return tasks;
  const byPosition = new Map<unknown, unknown>();
  for (const task of tasks) {
    const position = valueIn(task, "position");
    if (!byPosition.has(position)) byPosition.set(position, task);
  }
  return Array.from({ length: count }, (_, position) => byPosition.get(position));
}

/** How the tasks of a call ended according to something read from a session, which can hold anything. */
function readOutcomes(saved: unknown): Outcomes | undefined {
  const mode = valueIn(saved, "mode") as Outcomes["mode"];
  const tasks = listIn(saved, "tasks");
  if (!tasks) return undefined;
  const count = tasks.length;
  const isFitting = mode === "parallel" ? count > 0 : (mode === "single" && count === 1) || (mode === "none" && !count);
  if (!isFitting) return undefined;
  const ordered = inOriginalOrder(tasks, count);
  // Here a value that cannot be read must not pass for a missing one, because a task can lack a model or level.
  return tryRead(() => (ordered.every(isTask) ? { mode, tasks: ordered.map(withoutReply) } : undefined));
}

/** A saved call, if its evidence of how the tasks ended is complete and unchanged. */
export function readCall(saved: unknown): CallDetails | undefined {
  const outcomes = readOutcomes(saved);
  const { content, tasks, replies } = digestIn(saved);
  if (!outcomes || !isDigest(content) || !isDigest(replies) || tasks !== tasksDigest(outcomes)) return undefined;
  return { ...outcomes, digest: { content, tasks, replies } };
}

const hasOwnContent = ({ digest }: CallDetails, returned: Returned) => digest.content === contentDigest(returned);

const isTooLong = ({ content, isError }: Returned) => isError && textOf(content).startsWith(TOO_LONG);

function isBatchOf(tasks: TaskResult[], text: string): boolean {
  let replies: unknown;
  try {
    replies = JSON.parse(text);
  } catch {
    return false;
  }
  return (
    Array.isArray(replies) &&
    replies.length === tasks.length &&
    tasks.every(({ agent, status }, index) => {
      const reply: unknown = replies[index];
      if (!isRecord(reply) || reply.agent !== agent || reply.status !== status) return false;
      return typeof (status === "completed" ? reply.output : reply.error) === "string";
    })
  );
}

/** Whether nothing in a result contradicts how its tasks are said to have ended. A replaced one tells nothing. */
function fitsContent(call: CallDetails, returned: Returned): boolean {
  if (!hasOwnContent(call, returned)) return true;
  const { isError } = returned;
  const text = textOf(returned.content);
  const { mode, tasks } = call;
  if (mode === "none") return isError;
  if (mode === "parallel") return isError ? isTooLong(returned) : isBatchOf(tasks, text);
  return tasks.every((task) =>
    task.status === "completed" ? isError === isTooLong(returned) : isError && text.startsWith(failureHeading(task)),
  );
}

/** A model or thinking level that the parent did not choose can be any. */
const isRequestOf = ({ agent, title, task, model, thinkingLevel }: TaskResult, request: unknown) =>
  isRecord(request) &&
  request.agent === agent &&
  request.title === title &&
  request.task === task &&
  (request.model ?? model) === model &&
  (request.thinkingLevel ?? thinkingLevel) === thinkingLevel;

function isAsRequested({ mode, tasks }: CallDetails, args: unknown): boolean {
  if (mode === "none") return true;
  const requests = mode === "parallel" ? listIn(args, "tasks") : [args];
  if (requests?.length !== tasks.length) return false;
  // A choice that cannot be read must not pass for one that the parent left open.
  return tryRead(() => tasks.every((task, index) => isRequestOf(task, requests[index]))) ?? false;
}

function textIn(task: unknown, field: keyof Reply): string | undefined {
  const text = valueIn(task, field);
  return typeof text === "string" ? text : undefined;
}

/**
 * The replies and errors that the details of a result hold, if these are still the original ones. An error that another
 * extension added is not, so the digest is compared without those that the task may not have had.
 */
function originalReplies(details: unknown, { tasks, digest }: CallDetails): Reply[] | undefined {
  const saved = inOriginalOrder(listIn(details, "tasks") ?? [], tasks.length).map((task) => ({
    status: valueIn(task, "status"),
    output: textIn(task, "output") ?? "",
    error: textIn(task, "error"),
  }));
  const mayHaveError: ((position: number) => boolean)[] = [
    (position) => saved[position]!.status === "failed",
    (position) => tasks[position]!.status === "failed",
    () => false,
    () => true,
  ];
  return mayHaveError
    .map((hasError) =>
      saved.map(({ output, error }, position) => ({
        output,
        ...(error !== undefined && hasError(position) && { error }),
      })),
    )
    .find((replies) => repliesDigest(replies) === digest.replies);
}

const withReplies = (call: CallDetails, replies: Reply[] | undefined): CallDetails => ({
  ...call,
  tasks: call.tasks.map((task, index) => ({ ...task, ...replies?.[index] })),
});

/** The details of a result if they still tell how its tasks ended, even if their replies were changed. */
export function unchangedDetails(result: Returned & { details?: unknown }): CallDetails | undefined {
  const details = valueIn(result, "details");
  const call = readCall(details);
  return call && fitsContent(call, result) ? withReplies(call, originalReplies(details, call)) : undefined;
}

/**
 * The replies that the content leaves out, unless that was replaced: all of them if they were too long, or the partial
 * one of a single task that did not complete. The labels rely only on what is verified without the outcomes.
 */
function unreturnedReplies(
  call: CallDetails,
  replies: Reply[],
  returned: Returned,
  isSingle: boolean,
): VerifiedReply[] {
  if (!returned.isError || !hasOwnContent(call, returned)) return [];
  if (!isTooLong(returned)) {
    return replies.filter(({ output }) => output).map(({ output }) => ({ output, completeness: "partial" }));
  }
  return replies
    .filter(({ output, error }) => output || error)
    .map((reply) => {
      if (reply.error !== undefined) return { ...reply, completeness: "partial" };
      // A single task that did not complete returns its error, which is never too long.
      return { ...reply, completeness: isSingle ? "complete" : "unknown" };
    });
}

export interface CallEvidence {
  /** What was recorded of the call apart from its result. */
  records: CallDetails[];
  /** Whether the details of the result are those of this call. A copy of another one's tells nothing about it. */
  hasOwnDetails: boolean;
  /** The arguments of the call. An extension can change them before the tasks run. */
  request: unknown;
}

/** The digest on record covers the error flag, so it fits at most one value of a flag that cannot be read. */
function errorFlagOf(result: Returned, record: CallDetails | undefined): boolean | undefined {
  const isError = valueIn(result, "isError");
  if (typeof isError === "boolean") return isError;
  const { content } = result;
  return [false, true].find((value) => record && hasOwnContent(record, { content, isError: value }));
}

/** Verifies the outcomes of a call and its replies independently, so that damage to one does not hide the other. */
export function verifyCall(
  result: Returned & { details?: unknown },
  { records, hasOwnDetails, request }: CallEvidence,
): CallResult {
  const { content } = result;
  const details = valueIn(result, "details");
  const [record] = records;
  const isError = errorFlagOf(result, record);
  // Without details, the flag is not shown.
  if (!record || isError === undefined) return { content, isError: isError ?? false, details: undefined };
  const returned = { content, isError };
  const own = hasOwnDetails ? details : undefined;
  const outcomes = readOutcomes(own);
  const tasks = outcomes && tasksDigest(outcomes);
  const savedDigest = digestIn(own);
  const ownDigest = { ...savedDigest, tasks: isDigest(savedDigest.tasks) ? savedDigest.tasks : tasks };
  // A missing or malformed digest says nothing, and leaves what the others say.
  const isAgreed = (...parts: (keyof CallDetails["digest"])[]) =>
    [...records.map(({ digest }) => digest), ownDigest].every((digest) =>
      parts.every((part) => !isDigest(digest[part]) || digest[part] === record.digest[part]),
    );

  const replies = originalReplies(details, record);
  const isConfirmed = tasks === record.digest.tasks;
  // A cancelled task normally has no error, so one that has needs the details to confirm that it was cancelled.
  const canHaveError = (status: TaskStatus) => status === "failed" || (status === "cancelled" && isConfirmed);
  const isVerified =
    isAgreed("content", "tasks", "replies") &&
    fitsContent(record, returned) &&
    // Without the details, a call that an extension changed before it ran looks like one with a damaged record.
    (isConfirmed || isAsRequested(record, request)) &&
    record.tasks.every(({ status }, index) => replies?.[index]?.error === undefined || canHaveError(status));
  if (isVerified) return { ...returned, details: withReplies(record, replies) };

  if (!replies || !isAgreed("content", "replies")) return { ...returned, details: undefined };
  const isSingle = [...records, details].every((saved) => valueIn(saved, "mode") === "single");
  return { ...returned, details: undefined, replies: unreturnedReplies(record, replies, returned, isSingle) };
}

/** A completion has no tool result whose replacement could be shown instead of its original reply. */
export function verifiedCompletion(details: CallDetails, returned: Returned): TaskResult[] | undefined {
  if (hasOwnContent(details, returned) && fitsContent(details, returned)) {
    return finalizedCall({ ...returned, details }).tasks;
  }
}

/** The tasks with the reply and error that are known to be their own, and the text that belongs to no single task. */
export function finalizedCall({ details, ...returned }: CallResult): { tasks: TaskResult[]; text?: string } {
  const text = textOf(returned.content);
  if (!details?.tasks.length) return { tasks: [], text };
  const { mode, tasks } = details;
  const [single] = mode === "single" ? tasks : [];
  if (!hasOwnContent(details, returned)) {
    const outcomes = outcomesOf(details).tasks;
    return single ? { tasks: outcomes.map((task) => ({ ...task, output: text })) } : { tasks: outcomes, text };
  }
  if (single?.status === "cancelled") return { tasks };
  if (single?.status === "failed") {
    return { tasks: [{ ...single, error: text.slice(failureHeading(single).length) }] };
  }
  if (returned.isError) return { tasks, text };
  const replies: { output: string; error: string }[] = single ? [{ output: text }] : JSON.parse(text);
  return {
    tasks: tasks.map((task, index) => {
      const { output, error } = replies[index]!;
      if (task.status === "completed") return { ...task, output };
      return task.status === "failed" ? { ...task, error } : task;
    }),
  };
}
