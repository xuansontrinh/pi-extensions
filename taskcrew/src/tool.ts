import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  ProjectTrustStore,
  truncateHead,
  type ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { discoverAgents, resolveAgent, UnknownAgentError, type Discovery, type ProjectTrust } from "./agents.js";
import { describeExtensionSource } from "./extensions.js";
import { createHistoryStore, type HistoryStore } from "./history.js";
import { createTaskLifecycle, type TaskExecution, type TaskLifecycle } from "./lifecycle.js";
import { until } from "./process-ownership.js";
import { resolveTask, type ResolvedTask } from "./resolve.js";
import {
  describeCall,
  failureHeading,
  MAX_VIEW_CHARS,
  printable,
  renderProgress,
  TOO_LONG,
  type CallDetails,
  type TaskResult,
  type TaskView,
} from "./renderer.js";
import { runAgent, type RunResult } from "./runner.js";
import type { Scheduler } from "./scheduler.js";
import {
  emptyUsage,
  isLive,
  THINKING_LEVELS,
  type AgentDefinition,
  type SubagentConfig,
  type SubagentTask,
  type ThinkingLevel,
} from "./types.js";
import { finalizedCall, REPLY_WITHHELD, type CallResult } from "./verification.js";

/** A long session keeps only its most recent tasks. */
const MAX_BOARD_TASKS = 100;

const taskProperties = {
  agent: { type: "string", description: "Name of the agent to delegate to." },
  title: {
    type: "string",
    description: "Recommended: a short title by which the user recognizes this task. The agent does not see it.",
  },
  task: { type: "string", description: "The task for the agent. It starts with a fresh conversation." },
  model: { type: "string", description: "Optional model for this task, instead of the agent's own." },
  thinkingLevel: {
    type: "string",
    enum: [...THINKING_LEVELS],
    description: "Optional thinking level for this task, instead of the agent's own.",
  },
};

export const BACKGROUND_GUIDANCE =
  "For direct background calls, TaskCrew automatically delivers final results and starts a follow-up turn when Pi is idle " +
  "on the originating branch in the live session. Continue independent work or end the turn. Do not sleep, poll status, " +
  "or repeatedly check files to wait. Wait for final results before starting dependent work.";

export const SUBAGENT_TOOL = {
  name: "subagent",
  label: "Crew member",
  description:
    "Delegate work to agents that each run in a separate Pi process with a fresh conversation. " +
    "Give either agent and task for one task, or tasks for a parallel batch. Preferably give each task a title. " +
    "A foreground batch returns a JSON array in input order, one object per task with agent and status, and output or error. " +
    "Direct calls follow the user's Crew member execution setting, regardless of the background flag. " +
    "A background acknowledgement lists task numbers and statuses, not final replies. " +
    BACKGROUND_GUIDANCE,
  parameters: {
    type: "object",
    properties: {
      ...taskProperties,
      background: {
        type: "boolean",
        description:
          "For nested calls only: run the single task or the entire batch in the background. Defaults to false.",
      },
      tasks: {
        type: "array",
        description: "Tasks to run in parallel. Do not combine with agent and task.",
        items: { type: "object", properties: taskProperties, required: ["agent", "task"], additionalProperties: false },
      },
    },
    additionalProperties: false,
  },
};

export type ToolContext = Pick<
  ExtensionToolContext,
  "cwd" | "hasUI" | "isProjectTrusted" | "ui" | "model" | "thinkingLevel" | "sessionManager"
>;

export function warnUser({ hasUI, ui }: Pick<ToolContext, "hasUI" | "ui">, message: string): void {
  if (hasUI) ui.notify(message, "warning");
  else console.error(message);
}

export interface ToolResult<Details = CallDetails> {
  content: { type: "text"; text: string }[];
  /** Pi saves both parts, so a finished call has a reply or error in its details only if the content does not hold it. */
  details: Details;
  isError?: boolean;
}

export type ToolProgress = ToolResult<{ mode: Request["mode"]; tasks: TaskView[] }>;
export type ToolUpdate = (update: ToolProgress) => void;

/** `removed` lists the tasks that the board does not keep, which can include the updated one. */
type BoardListener = (view: TaskView, removed: string[]) => void;

/** The latest state of each task of a parent session, keyed by task identity. */
export function createTaskBoard() {
  const views = new Map<string, TaskView>();
  const listeners = new Set<BoardListener>();
  const notify: BoardListener = (view, removed) => listeners.forEach((listener) => listener(view, removed));
  let lastNumber = 0;

  return {
    get lastNumber() {
      return lastNumber;
    },
    resumeNumbering(lastSaved: number): void {
      lastNumber = Math.max(lastNumber, lastSaved);
    },
    nextNumber: () => ++lastNumber,
    get: (id: string) => views.get(id),
    list: (): TaskView[] => [...views.values()],

    set(view: TaskView): void {
      views.set(view.id, view);
      const removed: string[] = [];
      for (const [id, task] of views) {
        if (views.size <= MAX_BOARD_TASKS) break;
        if (isLive(task)) continue;
        views.delete(id);
        removed.push(id);
      }
      notify(view, removed);
    },

    /** Replaces the replies of a call's tasks by those in the result that Pi saved, which other extensions can change. */
    finalize(tasks: readonly TaskView[], result: CallResult | undefined): void {
      const finalized = result ? finalizedCall(result).tasks : [];
      for (const [index, task] of tasks.entries()) {
        const kept = views.get(task.id);
        const { output: oldOutput, error: oldError, ...rest } = kept ?? task;
        const { output = "", error } = finalized[index] ?? {};
        const isWithheld = !output && !error && (oldOutput || oldError);
        const view: TaskView = {
          ...rest,
          output: isWithheld ? REPLY_WITHHELD : output.slice(-MAX_VIEW_CHARS),
          ...(error && { error }),
        };
        if (kept) this.set(view);
        // The inspector can still show a task that the board has dropped.
        else notify(view, [task.id]);
      }
    },

    subscribe(listener: BoardListener): () => void {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}

interface Request {
  mode: "single" | "parallel";
  background: boolean;
  tasks: SubagentTask[];
}

function parseTask(value: unknown, where: string): SubagentTask {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error(`${where} must be an object.`);
  const fields = value as Record<string, unknown>;
  for (const key of Object.keys(fields)) {
    if (!(key in taskProperties)) {
      const hint = key === "thinking" ? " Use thinkingLevel." : "";
      throw new Error(`${where} has unknown field "${key}".${hint}`);
    }
  }
  const { agent, title, task, model, thinkingLevel } = fields;
  if (typeof agent !== "string" || !agent) throw new Error(`${where} needs an agent name.`);
  if (typeof task !== "string" || !task) throw new Error(`${where} needs a task.`);
  if (title !== undefined && (typeof title !== "string" || !printable(title).trim())) {
    throw new Error(`${where}: title must be a non-empty string.`);
  }
  if (model !== undefined && (typeof model !== "string" || !model.trim())) {
    throw new Error(`${where}: model must be a non-empty string.`);
  }
  if (thinkingLevel !== undefined && !THINKING_LEVELS.includes(thinkingLevel as ThinkingLevel)) {
    throw new Error(`${where}: thinkingLevel must be one of ${THINKING_LEVELS.join(", ")}.`);
  }
  return {
    agent,
    ...(title !== undefined && { title }),
    task,
    ...(model !== undefined && { model }),
    ...(thinkingLevel !== undefined && { thinkingLevel: thinkingLevel as ThinkingLevel }),
  };
}

function parseRequest(params: unknown, maxBatchSize: number): Request {
  if (typeof params !== "object" || params === null || Array.isArray(params)) {
    throw new Error("Give either agent and task, or tasks.");
  }
  const { tasks, background = false, ...single } = params as Record<string, unknown>;
  if (typeof background !== "boolean") throw new Error("background must be a boolean.");
  if (tasks === undefined) {
    if (Object.keys(single).length === 0) throw new Error("Nothing to run: give either agent and task, or tasks.");
    return { mode: "single", background, tasks: [parseTask(single, "The task")] };
  }
  if (Object.keys(single).length > 0) throw new Error("Give either agent and task, or tasks, not both.");
  if (!Array.isArray(tasks) || tasks.length === 0) throw new Error("tasks must be a non-empty array.");
  if (tasks.length > maxBatchSize) {
    throw new Error(
      `A batch may hold at most ${maxBatchSize} tasks, got ${tasks.length}. Split it into smaller calls.`,
    );
  }
  return { mode: "parallel", background, tasks: tasks.map((task, index) => parseTask(task, `tasks[${index}]`)) };
}

function projectTrustOf(agentDir: string, ctx: ToolContext): ProjectTrust {
  if (!ctx.isProjectTrusted()) return "unconfirmed";
  try {
    return new ProjectTrustStore(agentDir).get(ctx.cwd) === true ? "explicit" : "unconfirmed";
  } catch {
    // Pi rejects a malformed trust store, so no decision in it can be taken as explicit.
    return "unconfirmed";
  }
}

/** A call cancelled before it starts must not start the operation at all. */
function untilAborted<T>(start: () => Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  return until(start(), signal);
}

type ApprovalUpdate = (phase: "Awaiting approval" | "Preparing" | "Denied") => void;

type Prepared =
  | { request: SubagentTask; agent: AgentDefinition; resolved: ResolvedTask }
  | { request: SubagentTask; unknownAgent: string };

/**
 * Nothing starts until every agent is resolved, so a refusal cannot leave half a batch running.
 * An unknown name only fails its own task in a batch; a single task has nothing else to run.
 */
async function prepare(
  request: Request,
  discovery: Discovery,
  agentDir: string,
  ctx: ToolContext,
  signal: AbortSignal,
  onApproval?: ApprovalUpdate,
): Promise<Prepared[]> {
  const projectTrust = projectTrustOf(agentDir, ctx);
  const parent = {
    ...(ctx.model && { model: `${ctx.model.provider}/${ctx.model.id}` }),
    ...(ctx.thinkingLevel && { thinkingLevel: ctx.thinkingLevel }),
  };
  const approve = ctx.hasUI
    ? (agent: AgentDefinition) =>
        untilAborted(async () => {
          const message = [
            printable(
              `The project agent "${agent.name}" from ${agent.filePath} is repo-controlled. Only continue for repositories you trust.`,
            ),
          ];
          if (agent.extensions?.length) {
            message.push(
              "Required Pi extensions (may download and install packages and execute code with your permissions):",
              ...agent.extensions.map((source) => `- ${printable(describeExtensionSource(agent.filePath, source))}`),
            );
          }
          onApproval?.("Awaiting approval");
          const approved = await ctx.ui.confirm("Run project agent?", message.join("\n"), { signal });
          onApproval?.(approved ? "Preparing" : "Denied");
          return approved;
        }, signal)
    : undefined;

  const agents = new Map<string, AgentDefinition | UnknownAgentError>();
  const prepared: Prepared[] = [];
  for (const task of request.tasks) {
    let agent = agents.get(task.agent);
    if (!agent) {
      try {
        agent = await resolveAgent({ name: task.agent, discovery, projectTrust, ...(approve && { approve }) });
      } catch (error) {
        if (request.mode === "single" || !(error instanceof UnknownAgentError)) throw error;
        agent = error;
      }
      agents.set(task.agent, agent);
    }
    prepared.push(
      agent instanceof UnknownAgentError
        ? { request: task, unknownAgent: agent.message }
        : { request: task, agent, resolved: resolveTask({ task, agent, parent }) },
    );
  }
  return prepared;
}

interface Run {
  agentDir: string;
  cwd: string;
  projectTrusted: boolean;
  scheduler: Scheduler;
  history: HistoryStore | undefined;
}

function runPrepared(
  { agent, resolved, request }: Extract<Prepared, { agent: AgentDefinition }>,
  { agentDir, cwd, projectTrusted, scheduler, history }: Run,
  { signal, onPrepare, onStart, onDispatch, onExecutionEnd, onSteeringReady, onProgress, onHistory }: TaskExecution,
): Promise<RunResult> {
  return scheduler.schedule(() => {
    // Remote extensions can wait for Pi's shared cache even after taking a crew slot.
    if (agent.extensions?.length) onPrepare?.();
    else onStart();
    return runAgent({
      agent,
      agentDir,
      task: request.task,
      resolved,
      cwd,
      projectTrusted,
      signal,
      ...(history && {
        history: {
          async startSession() {
            const session = await history.startSession(signal);
            if (session && !signal.aborted) onHistory({ file: session.file, startedAt: Date.now() });
            return session;
          },
        },
      }),
      onResolvingExtensions: onStart,
      ...(onDispatch && { onStart: onDispatch }),
      onExecutionEnd,
      ...(onSteeringReady && { onSteeringReady }),
      onProgress(progress) {
        onProgress({ ...progress, toolCount: progress.toolCount ?? progress.tools.length });
      },
    });
  }, signal);
}

function errorText({ status, error }: TaskResult): string {
  if (status === "cancelled") return "Cancelled before completion.";
  return error || "The agent failed without an error message.";
}

function sizeProblem(text: string): string | undefined {
  const { truncated, totalBytes, totalLines } = truncateHead(text);
  if (!truncated) return undefined;
  return (
    `${TOO_LONG}${totalBytes} bytes and ${totalLines} lines, over the limit of ${DEFAULT_MAX_BYTES} bytes and ${DEFAULT_MAX_LINES} lines for tool output, ` +
    "so nothing is returned. The complete results are kept in the tool details."
  );
}

function toolResult(text: string, mode: Request["mode"], tasks: TaskResult[], isError = false): ToolResult {
  const content: ToolResult["content"] = [{ type: "text", text }];
  return { content, details: describeCall(mode, tasks, { content, isError }), ...(isError && { isError }) };
}

function withoutReturned(task: TaskResult): TaskResult {
  const { error: _error, ...rest } = task;
  if (task.status === "failed") return rest;
  return task.status === "completed" ? { ...task, output: "" } : task;
}

function replyResult(text: string, mode: Request["mode"], tasks: TaskResult[], background: boolean): ToolResult {
  const problem = background ? undefined : sizeProblem(text);
  if (problem) return toolResult(problem, mode, tasks, true);
  return toolResult(text, mode, tasks.map(withoutReturned));
}

function singleResult(task: TaskResult, background: boolean): ToolResult {
  if (task.status === "completed") return replyResult(task.output, "single", [task], background);
  return toolResult(failureHeading(task) + errorText(task), "single", [withoutReturned(task)], true);
}

function batchResult(tasks: TaskResult[], background: boolean): ToolResult {
  const entries = tasks.map((task) =>
    task.status === "completed"
      ? { agent: task.agent, status: task.status, output: task.output }
      : { agent: task.agent, status: task.status, error: errorText(task) },
  );
  return replyResult(JSON.stringify(entries), "parallel", tasks, background);
}

export interface SubagentToolOptions {
  agentDir: string;
  config: SubagentConfig;
  scheduler: Scheduler;
  signal?: AbortSignal;
  board?: ReturnType<typeof createTaskBoard>;
  lifecycle?: TaskLifecycle;
}

export function createSubagentTool({
  agentDir,
  config,
  scheduler,
  signal: sessionSignal,
  board,
  lifecycle = createTaskLifecycle({ board: board ?? createTaskBoard() }),
}: SubagentToolOptions) {
  /** Settles once the previous call has queued its tasks or given up, because discovery and approval finish in any order. */
  let admission: Promise<void> = Promise.resolve();

  return {
    ...SUBAGENT_TOOL,
    board: lifecycle.board,

    /** For the calls from now on. The limit on concurrency applies to tasks that already wait, too. */
    configure(next: SubagentConfig): void {
      const { problem = next.history.problem } = config.history;
      config = { ...next, history: { ...next.history, ...(problem && { problem }) } };
      scheduler.setMaxConcurrency(next.maxConcurrency);
    },

    async execute(
      _toolCallId: string,
      params: unknown,
      callSignal: AbortSignal | undefined,
      onUpdate: ToolUpdate | undefined,
      ctx: ToolContext,
      isByOtherTool = false,
      onBackground?: (final: Promise<ToolResult>) => void,
      onApproval?: ApprovalUpdate,
      recordLaunch?: Parameters<TaskLifecycle["startBatch"]>[1]["recordLaunch"],
    ): Promise<ToolResult<CallDetails | { background: true }>> {
      const request = parseRequest(params, config.maxBatchSize);
      const background = isByOtherTool ? request.background : config.subagentExecution === "background";
      const signal = AbortSignal.any([callSignal, sessionSignal].filter((s) => s !== undefined));
      const turn = admission;
      let admitted!: () => void;
      admission = new Promise<void>((resolve) => (admitted = resolve));
      let views: TaskView[] = [];
      let running: ReturnType<TaskLifecycle["startBatch"]>;
      try {
        const prepared = await untilAborted(async () => {
          const discovery = await discoverAgents({ agentDir, cwd: ctx.cwd });
          const tasks = await prepare(request, discovery, agentDir, ctx, signal, onApproval);
          await turn;
          return tasks;
        }, signal);
        signal.throwIfAborted();
        // A temporary parent can have a session file that it never writes to, but it has no session directory.
        const history =
          config.history.enabled && ctx.sessionManager.getSessionDir() !== ""
            ? createHistoryStore({
                agentDir,
                problem: config.history.problem,
                onWarning: (message) => warnUser(ctx, message),
              })
            : undefined;
        const run = { agentDir, cwd: ctx.cwd, projectTrusted: ctx.isProjectTrusted(), scheduler, history };
        running = lifecycle.startBatch(
          prepared.map((item) => {
            const { agent, title, task, model, thinkingLevel } = {
              ...item.request,
              ...("resolved" in item && item.resolved),
            };
            const identity = {
              agent,
              task,
              ...(title && { title }),
              ...(model && { model }),
              ...(thinkingLevel && { thinkingLevel }),
            };
            return {
              kind: "agent",
              identity,
              run:
                "unknownAgent" in item
                  ? { status: "failed", error: item.unknownAgent, usage: emptyUsage }
                  : (execution) => runPrepared(item, run, execution),
            };
          }),
          {
            signal,
            background,
            withholdReplies: isByOtherTool,
            ...(recordLaunch && { recordLaunch }),
            onUpdate(tasks) {
              views = tasks;
              onUpdate?.({
                content: [{ type: "text", text: renderProgress(tasks, { now: Date.now() }).join("\n") }],
                details: { mode: request.mode, tasks },
              });
            },
          },
        );
      } finally {
        // A call that leaves early still holds its place, so later calls cannot overtake the one it waited behind.
        void turn.then(admitted);
      }
      const finalResult = (results: RunResult[], background: boolean) => {
        const tasks = views.map((view, index) => {
          const {
            id,
            kind: _kind,
            mode: _mode,
            tools: _tools,
            toolCount: _toolCount,
            lastTool: _lastTool,
            history: _history,
            dispatched: _dispatched,
            ...task
          } = view;
          const { output, partialOutput } = results[index]!;
          return { ...task, number: Number(id), output: output ?? partialOutput ?? "" };
        });
        return request.mode === "single" ? singleResult(tasks[0]!, background) : batchResult(tasks, background);
      };
      const response = await running.response;
      if (Array.isArray(response)) return finalResult(response, false);
      onBackground?.(running.final.then((results) => finalResult(results, !isByOtherTool)));
      return { content: [{ type: "text", text: JSON.stringify(response) }], details: { background: true } };
    },
  };
}
