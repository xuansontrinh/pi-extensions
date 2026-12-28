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
import { until } from "./process-ownership.js";
import { resolveTask, type ResolvedTask } from "./resolve.js";
import {
  describeCall,
  failureHeading,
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
  THINKING_LEVELS,
  type AgentDefinition,
  type SubagentConfig,
  type SubagentTask,
  type ThinkingLevel,
  type ToolActivity,
  type Usage,
} from "./types.js";
import { FINAL_STATUSES, finalizedCall, type CallResult } from "./verification.js";

/** While a task runs and in the inspector, only the end of a long reply is kept. */
export const MAX_VIEW_CHARS = 50_000;
/** A long session keeps only its most recent tasks. */
const MAX_BOARD_TASKS = 100;
export const REPLY_WITHHELD = "The conversation does not tell reliably what this task replied.";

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

export const SUBAGENT_TOOL = {
  name: "subagent",
  label: "Crew member",
  description:
    "Delegate work to agents that each run in a separate Pi process with a fresh conversation. " +
    "Give either agent and task for one task, or tasks for a parallel batch. Preferably give each task a title. " +
    "A batch returns a JSON array in input order, one object per task with agent and status, and output or error.",
  parameters: {
    type: "object",
    properties: {
      ...taskProperties,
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

/** For an ended task of a call by another tool: that tool can have changed the reply, and no session tells what it was. */
export const withholdReply = ({ error: _error, ...task }: TaskView): TaskView => ({
  ...task,
  output: task.status === "cancelled" ? "" : REPLY_WITHHELD,
});

/** The latest state of each task of a parent session, keyed by task identity. */
export function createTaskBoard() {
  const views = new Map<string, TaskView>();
  const listeners = new Set<BoardListener>();
  const notify: BoardListener = (view, removed) => listeners.forEach((listener) => listener(view, removed));

  return {
    list: (): TaskView[] => [...views.values()],

    set(view: TaskView): void {
      views.set(view.id, view);
      const removed: string[] = [];
      for (const [id, { status }] of views) {
        if (views.size <= MAX_BOARD_TASKS) break;
        if (status === "queued" || status === "running") continue;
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
  const { tasks, ...single } = params as Record<string, unknown>;
  if (tasks === undefined) {
    if (Object.keys(single).length === 0) throw new Error("Nothing to run: give either agent and task, or tasks.");
    return { mode: "single", tasks: [parseTask(single, "The task")] };
  }
  if (Object.keys(single).length > 0) throw new Error("Give either agent and task, or tasks, not both.");
  if (!Array.isArray(tasks) || tasks.length === 0) throw new Error("tasks must be a non-empty array.");
  if (tasks.length > maxBatchSize) {
    throw new Error(
      `A batch may hold at most ${maxBatchSize} tasks, got ${tasks.length}. Split it into smaller calls.`,
    );
  }
  return { mode: "parallel", tasks: tasks.map((task, index) => parseTask(task, `tasks[${index}]`)) };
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
): Promise<Prepared[]> {
  const projectTrust = projectTrustOf(agentDir, ctx);
  const parent = {
    ...(ctx.model && { model: `${ctx.model.provider}/${ctx.model.id}` }),
    ...(ctx.thinkingLevel && { thinkingLevel: ctx.thinkingLevel }),
  };
  const approve = ctx.hasUI
    ? (agent: AgentDefinition) =>
        untilAborted(() => {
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
          return ctx.ui.confirm("Run project agent?", message.join("\n"), { signal });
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

export const emptyUsage: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 };

function newView(id: string, item: Prepared): TaskView {
  const { agent, title, task, model, thinkingLevel } = { ...item.request, ...("resolved" in item && item.resolved) };
  const optional = { ...(title && { title }), ...(model && { model }), ...(thinkingLevel && { thinkingLevel }) };
  const view = { id, agent, task, ...optional, usage: emptyUsage, tools: [], output: "" };
  if ("unknownAgent" in item) return { ...view, status: "failed", error: item.unknownAgent };
  return { ...view, status: "queued" };
}

interface Run {
  agentDir: string;
  cwd: string;
  projectTrusted: boolean;
  scheduler: Scheduler;
  signal: AbortSignal;
  history: HistoryStore | undefined;
  track(change: Partial<TaskView>): void;
}

/** Returns the complete output, of which the tracked view keeps only the end. */
async function runPrepared(
  item: Prepared,
  { agentDir, cwd, projectTrusted, scheduler, signal, history, track }: Run,
): Promise<string> {
  if ("unknownAgent" in item) return "";
  const { agent, resolved, request } = item;
  let tools: ToolActivity[] = [];
  const start = () => {
    const markRunning = () => track({ status: "running", startedAt: Date.now() });
    const hasExtensions = !!agent.extensions?.length;
    if (!hasExtensions) markRunning();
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
            const session = await history.startSession();
            // After a cancellation, no child starts that could save anything.
            if (session && !signal.aborted) track({ history: { file: session.file, startedAt: Date.now() } });
            return session;
          },
        },
      }),
      ...(hasExtensions && { onStart: markRunning }),
      onProgress(progress) {
        tools = progress.tools;
        const { toolCount = tools.length } = progress;
        track({ ...progress, toolCount, output: progress.output.slice(-MAX_VIEW_CHARS) });
      },
    });
  };
  let result: RunResult;
  try {
    result = await scheduler.schedule(start, signal);
  } catch (error) {
    result = signal.aborted
      ? { status: "cancelled", usage: emptyUsage }
      : { status: "failed", error: (error as Error).message, usage: emptyUsage };
  }
  const { status, usage, error, output = result.partialOutput ?? "" } = result;
  track({
    status,
    endedAt: Date.now(),
    usage,
    // A run can end before its tools do.
    tools: tools.flatMap((tool, index) => (tool.state === "running" ? [] : [{ number: index + 1, ...tool }])),
    output: output.slice(-MAX_VIEW_CHARS),
    ...(error && { error }),
  });
  return output;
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

function boundedResult(text: string, mode: Request["mode"], tasks: TaskResult[]): ToolResult {
  const problem = sizeProblem(text);
  if (problem) return toolResult(problem, mode, tasks, true);
  return toolResult(text, mode, tasks.map(withoutReturned));
}

function singleResult(task: TaskResult): ToolResult {
  if (task.status === "completed") return boundedResult(task.output, "single", [task]);
  return toolResult(failureHeading(task) + errorText(task), "single", [withoutReturned(task)], true);
}

function batchResult(tasks: TaskResult[]): ToolResult {
  const entries = tasks.map((task) =>
    task.status === "completed"
      ? { agent: task.agent, status: task.status, output: task.output }
      : { agent: task.agent, status: task.status, error: errorText(task) },
  );
  return boundedResult(JSON.stringify(entries), "parallel", tasks);
}

export interface SubagentToolOptions {
  agentDir: string;
  config: SubagentConfig;
  scheduler: Scheduler;
  signal?: AbortSignal;
  /** The number of the last task that the session already has. */
  lastTaskNumber?: number;
}

export function createSubagentTool({
  agentDir,
  config,
  scheduler,
  signal: sessionSignal,
  lastTaskNumber = 0,
}: SubagentToolOptions) {
  /** Settles once the previous call has queued its tasks or given up, because discovery and approval finish in any order. */
  let admission: Promise<void> = Promise.resolve();
  const board = createTaskBoard();

  return {
    ...SUBAGENT_TOOL,
    board,

    /**
     * For the calls from now on. The limit on concurrency applies to tasks that already wait, too. History settings that
     * the session could not trust stay untrusted, because a later change does not prove who wrote them.
     */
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
    ): Promise<ToolResult> {
      const request = parseRequest(params, config.maxBatchSize);
      const signal = AbortSignal.any([callSignal, sessionSignal].filter((s) => s !== undefined));
      const turn = admission;
      let admitted!: () => void;
      admission = new Promise<void>((resolve) => (admitted = resolve));
      const views: TaskView[] = [];
      const showOnBoard = (view: TaskView) =>
        board.set(isByOtherTool && FINAL_STATUSES.includes(view.status) ? withholdReply(view) : view);
      const reportProgress = () =>
        onUpdate?.({
          content: [{ type: "text", text: renderProgress(views, { now: Date.now() }).join("\n") }],
          details: { mode: request.mode, tasks: [...views] },
        });
      let running: Promise<string>[];
      try {
        const prepared = await untilAborted(async () => {
          const discovery = await discoverAgents({ agentDir, cwd: ctx.cwd });
          const tasks = await prepare(request, discovery, agentDir, ctx, signal);
          await turn;
          return tasks;
        }, signal);
        views.push(...prepared.map((item) => newView(String(++lastTaskNumber), item)));
        views.forEach(showOnBoard);
        reportProgress();
        // A temporary parent can have a session file that it never writes to, but it has no session directory.
        const history =
          config.history.enabled && ctx.sessionManager.getSessionDir() !== ""
            ? createHistoryStore({
                agentDir,
                problem: config.history.problem,
                onWarning: (message) => warnUser(ctx, message),
              })
            : undefined;
        running = prepared.map((item, index) =>
          runPrepared(item, {
            agentDir,
            cwd: ctx.cwd,
            projectTrusted: ctx.isProjectTrusted(),
            scheduler,
            signal,
            history,
            track(change) {
              views[index] = { ...views[index]!, ...change };
              showOnBoard(views[index]!);
              reportProgress();
            },
          }),
        );
      } finally {
        // A call that leaves early still holds its place, so later calls cannot overtake the one it waited behind.
        void turn.then(admitted);
      }
      const outputs = await Promise.all(running);
      const tasks = views.map(({ id, tools: _tools, toolCount: _toolCount, history: _history, ...task }, index) => ({
        ...task,
        number: Number(id),
        output: outputs[index]!,
      }));
      return request.mode === "single" ? singleResult(tasks[0]!) : batchResult(tasks);
    },
  };
}
