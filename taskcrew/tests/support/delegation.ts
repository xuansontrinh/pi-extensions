import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { createEventBus, SessionManager, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { expect, onTestFinished, vi } from "vitest";
import extension from "../../index.js";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { createTaskLifecycle } from "../../src/lifecycle.js";
import { createScheduler } from "../../src/scheduler.js";
import { runAgent, type RunOptions, type RunResult } from "../../src/runner.js";
import { createSubagentTool, createTaskBoard } from "../../src/tool.js";
import type { SubagentConfig } from "../../src/types.js";
import { patient } from "./readiness.js";
import { cancelled } from "./run-results.js";
import { makeTempDir, writeFileIn } from "./temp-dir.js";

export interface ToolResult {
  content: { type: "text"; text: string }[];
  details: unknown;
  isError?: boolean;
}

export interface ToolContext {
  cwd: string;
  hasUI: boolean;
  isProjectTrusted(): boolean;
  ui: { confirm(title: string, message: string): Promise<boolean> };
  model: undefined;
  thinkingLevel: undefined;
}

interface SchemaProperty {
  items?: { properties: Record<string, unknown> };
}

export interface RegisteredTool {
  name: string;
  parameters: { properties: Record<string, SchemaProperty> };
  execute(
    toolCallId: string,
    params: unknown,
    signal: AbortSignal | undefined,
    onUpdate: ((update: ToolResult) => void) | undefined,
    ctx: ToolContext,
    isByOtherTool?: boolean,
    onBackground?: (final: Promise<ToolResult>) => void,
  ): Promise<ToolResult>;
}

export interface HeldRun {
  options: RunOptions;
  finished: boolean;
  finish(result: RunResult): void;
}

export { completed, failed } from "./run-results.js";

export const reviewCartTool = "review_cart";
export const nestedCrew: ExtensionFactory = (api) => {
  api.registerTool({
    name: reviewCartTool,
    label: "Review cart",
    description: "Delegate a cart review.",
    parameters: { type: "object" },
    async execute(_id, input, signal, _update, ctx) {
      const { result, isError } = await ctx.executeTool("subagent", input, signal ? { signal } : undefined);
      return { ...result, isError };
    },
  });
};

/** Test files must mock "../src/runner.js" so that no child process starts. */
export function answerRuns(answer: (options: RunOptions) => RunResult): void {
  vi.mocked(runAgent)
    .mockReset()
    .mockImplementation(async (options) => answer(options));
}

export function holdRuns(onAbort: (options: RunOptions) => RunResult = () => cancelled): HeldRun[] {
  const runs: HeldRun[] = [];
  vi.mocked(runAgent)
    .mockReset()
    .mockImplementation(
      (options) =>
        new Promise((resolve) => {
          const run: HeldRun = {
            options,
            finished: false,
            finish: (result) => {
              run.finished = true;
              resolve(result);
            },
          };
          runs.push(run);
          if (options.signal?.aborted) run.finish(onAbort(options));
          options.signal?.addEventListener("abort", () => run.finish(onAbort(options)), { once: true });
        }),
    );
  return runs;
}

export const startedTasks = (runs: HeldRun[]) => runs.map((run) => run.options.task);

export const waitForStartedTasks = (runs: HeldRun[], count: number) =>
  vi.waitFor(() => expect(startedTasks(runs), "started tasks").toHaveLength(count), patient);

export async function delegationHome(config?: Partial<SubagentConfig>) {
  const agentDir = await makeTempDir();
  const cwd = await realpath(await makeTempDir());
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  if (config) await writeFileIn(agentDir, "taskcrew/settings.json", JSON.stringify(config));
  return { agentDir, cwd };
}

export type Home = Awaited<ReturnType<typeof delegationHome>>;

export function writeAgent(
  dir: string,
  name: string,
  settings: string[] = [],
  instructions = "Do the work.",
): Promise<string> {
  const markdown = ["---", `name: ${name}`, `description: The ${name} agent`, ...settings, "---", "", instructions, ""];
  return writeFileIn(dir, `${name}.md`, markdown.join("\n"));
}

export const globalAgentsDir = (home: Home) => join(home.agentDir, "agents");

export const writeProjectAgent = (home: Home, name: string) => writeAgent(join(home.cwd, ".pi", "agents"), name);

export const saveProjectTrust = (home: Home, contents: string) => writeFileIn(home.agentDir, "trust.json", contents);

export const toolContext = (cwd: string, overrides: Partial<ToolContext> = {}): ToolContext => ({
  cwd,
  hasUI: false,
  isProjectTrusted: () => true,
  ui: { confirm: async () => false },
  model: undefined,
  thinkingLevel: undefined,
  ...overrides,
});

export const callTool = (
  tool: RegisteredTool,
  params: unknown,
  ctx: ToolContext,
  signal?: AbortSignal,
  onUpdate?: (update: ToolResult) => void,
) => tool.execute("call", params, signal, onUpdate, ctx);

export const textOf = (result: ToolResult) => result.content.map((block) => block.text).join("");

export function sessionTool(
  { agentDir }: Home,
  settings: Partial<SubagentConfig> = {},
  lifecycle?: ReturnType<typeof createTaskLifecycle>,
) {
  const config: SubagentConfig = { ...DEFAULT_CONFIG, subagentExecution: "foreground", ...settings };
  return createSubagentTool({
    agentDir,
    config,
    ...(lifecycle && { lifecycle }),
    scheduler: createScheduler({ maxConcurrency: config.maxConcurrency }),
  }) as unknown as RegisteredTool & Pick<ReturnType<typeof createSubagentTool>, "configure">;
}

export async function loadExtension(options?: Parameters<typeof extension>[1]) {
  const handlers = new Map<string, ((event: unknown, ctx: unknown) => unknown)[]>();
  const tools: RegisteredTool[] = [];
  const api: Record<string, unknown> = {
    events: createEventBus(),
    registerTool: (tool: RegisteredTool) => tools.push(tool),
    on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) =>
      handlers.set(name, [...(handlers.get(name) ?? []), handler]),
  };
  const pi = new Proxy(api, {
    get: (target, key) =>
      typeof key === "string" && key !== "then" && !(key in target) ? vi.fn() : Reflect.get(target, key),
  });
  await extension(pi as never, options);

  const emit = async (type: string, reason: string, ctx: unknown = {}) => {
    for (const handler of handlers.get(type) ?? []) await handler({ type, reason }, ctx);
  };
  return {
    tools,
    get tool(): RegisteredTool {
      const registered = tools.find((candidate) => candidate.name === "subagent");
      if (!registered) throw new Error("The extension did not register a tool named subagent.");
      return registered;
    },
    startSession: (ctx?: ToolContext) =>
      emit("session_start", "startup", { sessionManager: SessionManager.inMemory(ctx?.cwd), ...ctx }),
    shutdown: (reason: "quit" | "reload" | "new" | "resume" | "fork", ctx?: ToolContext) =>
      emit("session_shutdown", reason, ctx),
  };
}

export async function managedCrewSession(home: Home, ctx = toolContext(home.cwd)) {
  const lifecycle = createTaskLifecycle({ board: createTaskBoard() });
  const extension = await loadExtension({ lifecycle });
  onTestFinished(() => extension.shutdown("quit", ctx));
  await extension.startSession(ctx);
  return { tool: extension.tool, lifecycle, ctx };
}
