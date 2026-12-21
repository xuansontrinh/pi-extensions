import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  ProjectTrustStore,
  type ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { discoverAgents, resolveAgent, UnknownAgentError, type Discovery, type ProjectTrust } from "./agents.js";
import { until } from "./process-ownership.js";
import { resolveTask, type ResolvedTask } from "./resolve.js";
import { runAgent, type RunResult } from "./runner.js";
import type { Scheduler } from "./scheduler.js";
import {
  THINKING_LEVELS,
  type AgentDefinition,
  type SubagentConfig,
  type SubagentTask,
  type ThinkingLevel,
  type Usage,
} from "./types.js";

const taskProperties = {
  agent: { type: "string", description: "Name of the agent to delegate to." },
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
  label: "Subagent",
  description:
    "Delegate work to agents that each run in a separate Pi process with a fresh conversation. " +
    "Give either agent and task for one task, or tasks for a parallel batch. " +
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
  "cwd" | "hasUI" | "isProjectTrusted" | "ui" | "model" | "thinkingLevel"
>;

export interface TaskReport extends RunResult {
  agent: string;
  task: string;
  model?: string;
  thinkingLevel?: ThinkingLevel;
}

export interface ToolResult {
  content: { type: "text"; text: string }[];
  details: { results: TaskReport[] };
  isError?: boolean;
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
  const { agent, task, model, thinkingLevel } = fields;
  if (typeof agent !== "string" || !agent) throw new Error(`${where} needs an agent name.`);
  if (typeof task !== "string" || !task) throw new Error(`${where} needs a task.`);
  if (model !== undefined && (typeof model !== "string" || !model.trim())) {
    throw new Error(`${where}: model must be a non-empty string.`);
  }
  if (thinkingLevel !== undefined && !THINKING_LEVELS.includes(thinkingLevel as ThinkingLevel)) {
    throw new Error(`${where}: thinkingLevel must be one of ${THINKING_LEVELS.join(", ")}.`);
  }
  return {
    agent,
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
        untilAborted(
          () =>
            ctx.ui.confirm(
              "Run project agent?",
              `The project agent "${agent.name}" from ${agent.filePath} is repo-controlled. Only continue for repositories you trust.`,
              { signal },
            ),
          signal,
        )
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

const emptyUsage: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 };

async function runPrepared(
  item: Prepared,
  cwd: string,
  scheduler: Scheduler,
  signal: AbortSignal,
): Promise<TaskReport> {
  if ("unknownAgent" in item) {
    const { agent, task } = item.request;
    return { agent, task, status: "failed", error: item.unknownAgent, usage: emptyUsage };
  }
  const { request, agent, resolved } = item;
  const report = {
    agent: agent.name,
    task: request.task,
    ...(resolved.model && { model: resolved.model }),
    ...(resolved.thinkingLevel && { thinkingLevel: resolved.thinkingLevel }),
  };
  try {
    const result = await scheduler.schedule(
      () => runAgent({ agent, task: request.task, resolved, cwd, signal }),
      signal,
    );
    return { ...report, ...result };
  } catch (error) {
    if (signal.aborted) return { ...report, status: "cancelled", usage: emptyUsage };
    return { ...report, status: "failed", error: (error as Error).message, usage: emptyUsage };
  }
}

function errorText(report: TaskReport): string {
  if (report.status === "cancelled") return "Cancelled before completion.";
  return report.error || "The agent failed without an error message.";
}

function sizeProblem(text: string): string | undefined {
  const bytes = Buffer.byteLength(text);
  const lines = text.split("\n").length;
  if (bytes <= DEFAULT_MAX_BYTES && lines <= DEFAULT_MAX_LINES) return undefined;
  return (
    `The result is ${bytes} bytes and ${lines} lines, over the limit of ${DEFAULT_MAX_BYTES} bytes and ${DEFAULT_MAX_LINES} lines for tool output, ` +
    "so nothing is returned. The complete results are kept in the tool details."
  );
}

function toolResult(text: string, results: TaskReport[], isError = false): ToolResult {
  return { content: [{ type: "text", text }], details: { results }, ...(isError && { isError }) };
}

function singleResult(report: TaskReport): ToolResult {
  if (report.status === "completed") return toolResult(report.output ?? "", [report]);
  return toolResult(`Agent "${report.agent}" ${report.status}: ${errorText(report)}`, [report], true);
}

function batchResult(reports: TaskReport[]): ToolResult {
  const entries = reports.map((report) =>
    report.status === "completed"
      ? { agent: report.agent, status: report.status, output: report.output ?? "" }
      : { agent: report.agent, status: report.status, error: errorText(report) },
  );
  const text = JSON.stringify(entries);
  const problem = sizeProblem(text);
  return problem ? toolResult(problem, reports, true) : toolResult(text, reports);
}

export interface SubagentToolOptions {
  agentDir: string;
  config: SubagentConfig;
  scheduler: Scheduler;
  signal?: AbortSignal;
}

export function createSubagentTool({ agentDir, config, scheduler, signal: sessionSignal }: SubagentToolOptions) {
  /** Settles once the previous call has queued its tasks or given up, because discovery and approval finish in any order. */
  let admission: Promise<void> = Promise.resolve();

  return {
    ...SUBAGENT_TOOL,
    async execute(
      _toolCallId: string,
      params: unknown,
      callSignal: AbortSignal | undefined,
      _onUpdate: unknown,
      ctx: ToolContext,
    ): Promise<ToolResult> {
      const request = parseRequest(params, config.maxBatchSize);
      const signal = AbortSignal.any([callSignal, sessionSignal].filter((s) => s !== undefined));
      const turn = admission;
      let admitted!: () => void;
      admission = new Promise<void>((resolve) => (admitted = resolve));
      let running: Promise<TaskReport>[];
      try {
        const prepared = await untilAborted(async () => {
          const discovery = await discoverAgents({ agentDir, cwd: ctx.cwd });
          const tasks = await prepare(request, discovery, agentDir, ctx, signal);
          await turn;
          return tasks;
        }, signal);
        running = prepared.map((item) => runPrepared(item, ctx.cwd, scheduler, signal));
      } finally {
        // A call that leaves early still holds its place, so later calls cannot overtake the one it waited behind.
        void turn.then(admitted);
      }
      const reports = await Promise.all(running);
      return request.mode === "single" ? singleResult(reports[0]!) : batchResult(reports);
    },
  };
}
