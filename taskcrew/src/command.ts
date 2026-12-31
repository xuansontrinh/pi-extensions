import { accessSync, constants, realpathSync } from "node:fs";
import { basename, isAbsolute, resolve } from "node:path";
import {
  getAgentDir,
  getShellConfig,
  type ExtensionAPI,
  type ExtensionContext,
  type ShellConfig,
  type ToolDefinition,
  type ToolLoadout,
} from "@earendil-works/pi-coding-agent";
import { createCommandLogStore } from "./command-logs.js";
import {
  COMMAND_OUTPUT_LIMITS,
  commandOutputNotice,
  createCommandOutput,
  formatCommandResult,
} from "./command-output.js";
import { DEFAULT_TIMEOUT_SECONDS, runCommand } from "./command-runner.js";
import type { createCompletionDelivery } from "./completion.js";
import { readConfig, settingsFile } from "./config.js";
import { isRecord } from "./events.js";
import type { TaskLifecycle } from "./lifecycle.js";
import { RUN_MARKER_VARIABLE } from "./process-ownership.js";
import { commandTitle, printable } from "./renderer.js";
import {
  describeNumbers,
  NUMBERS_ENTRY,
  onTaskOrigin,
  taskOrigin,
  type CallPlace,
  type TaskOrigin,
} from "./transcript.js";
import { BACKGROUND_GUIDANCE, warnUser } from "./tool.js";
import { COMMAND_TOOL, type SubagentConfig } from "./types.js";

const OUTPUT_TOOL = "taskcrew_output";
const MANAGED_TOOLS = [COMMAND_TOOL, OUTPUT_TOOL] as const;
const GUIDANCE =
  "Use native bash for quick, routine work. Prefer taskcrew_command for local commands that may take a long time, " +
  "produce substantial output, or need inspection, cancellation or moving to the background. Start in the foreground " +
  "unless background execution was requested or independent work can proceed. Wait for the final result before dependent " +
  "work; a background acknowledgement is not completion. Never retry a command denied by Bash or taskcrew_command through another tool.";

const COMMAND_PARAMETERS = {
  type: "object",
  additionalProperties: false,
  properties: {
    command: { type: "string", description: "The non-interactive command to run in the current working directory." },
    timeout: { type: "number", exclusiveMinimum: 0, description: "Execution timeout in seconds." },
    background: { type: "boolean", description: "Release the caller once the command is running." },
  },
  required: ["command"],
} as const;

const OUTPUT_PARAMETERS = {
  type: "object",
  additionalProperties: false,
  properties: {
    task: { type: "integer", minimum: 1, description: "The managed command's TaskCrew task number." },
    offset: { type: "integer", minimum: 1, description: "One-based starting line. Omit for the latest lines." },
    limit: { type: "integer", minimum: 1, maximum: COMMAND_OUTPUT_LIMITS.pageLines },
  },
  required: ["task"],
} as const;

interface CommandInput {
  command: string;
  timeout?: number;
  background?: boolean;
}

function parseCommand(value: unknown): CommandInput {
  if (!isRecord(value) || Object.keys(value).some((key) => !Object.hasOwn(COMMAND_PARAMETERS.properties, key))) {
    throw new Error("Expected a command, optional timeout and optional background flag.");
  }
  const { command, timeout, background } = value;
  if (typeof command !== "string" || !command.trim() || command.includes("\0"))
    throw new Error("Expected a nonempty command without NUL characters.");
  if (timeout !== undefined && (typeof timeout !== "number" || !Number.isFinite(timeout * 1000) || timeout <= 0)) {
    throw new Error("Expected a positive timeout in seconds.");
  }
  if (background !== undefined && typeof background !== "boolean")
    throw new Error("Expected a boolean background flag.");
  return { command, ...(timeout !== undefined && { timeout }), ...(background !== undefined && { background }) };
}

function localShell(pi: ExtensionAPI, ctx: ExtensionContext, bashActive: boolean): ShellConfig {
  if (ctx.mode !== "tui" || !ctx.hasUI || !["linux", "darwin", "win32"].includes(process.platform)) {
    throw new Error("Managed commands require a compatible local Pi terminal session.");
  }
  if (process.env[RUN_MARKER_VARIABLE] !== undefined) {
    throw new Error("Managed commands are unavailable in restricted helpers.");
  }
  if (!ctx.isProjectTrusted?.()) throw new Error("TaskCrew could not verify project trust.");
  const bash = pi.getAllTools?.().find(({ name }) => name === "bash");
  if (!bashActive) throw new Error("Pi's Bash tool is not active.");
  if (bash?.sourceInfo && bash.sourceInfo.path !== "builtin:bash") {
    throw new Error("Another tool replaces Bash. Managed commands require Pi's native Bash tool.");
  }
  // Pi gives SDK base tool overrides a built-in source path but drops their prompt guidelines.
  if (bash?.sourceInfo?.path !== "builtin:bash" || !bash.promptGuidelines?.length) {
    throw new Error("TaskCrew could not verify that Pi's native Bash tool is unmodified.");
  }
  const settings = pi.getSettings?.();
  if (!settings || settings.shellPath || settings.shellCommandPrefix || process.env.BASH_ENV || process.env.ENV) {
    throw new Error(
      "Could not verify local Bash execution protections; managed commands cannot bypass shell settings.",
    );
  }
  const shell = getShellConfig();
  const executable = isAbsolute(shell.shell) ? realpathSync(shell.shell) : shell.shell;
  const windows = process.platform === "win32";
  if (
    !isAbsolute(executable) ||
    !/^bash(?:\.exe)?$/i.test(basename(shell.shell)) ||
    (windows &&
      (shell.commandTransport !== "env" ||
        /(?:^|[\\/])(?:WindowsApps|System32|Sysnative)(?:[\\/]|$)/i.test(executable)))
  ) {
    throw new Error("Managed commands require a local Bash executable with owned processes (not a WSL launcher).");
  }
  accessSync(executable, constants.X_OK);
  return shell;
}

export function registerManagedCommand(
  pi: ExtensionAPI,
  sessionSignal: AbortSignal,
  lifecycle: TaskLifecycle,
  deliverCompletion: ReturnType<typeof createCompletionDelivery>["deliver"],
  display: {
    recordStart(input: object, number: number): CallPlace | undefined;
    recordReceipt(input: object, origin: TaskOrigin, text: string): void;
    renderCall: NonNullable<ToolDefinition<typeof COMMAND_PARAMETERS, unknown>["renderCall"]>;
    renderResult: NonNullable<ToolDefinition<typeof COMMAND_PARAMETERS, unknown>["renderResult"]>;
  },
) {
  const logs = createCommandLogStore(COMMAND_OUTPUT_LIMITS);
  const origins = new Map<
    number,
    { origin: TaskOrigin; capture: ReturnType<typeof createCommandOutput>; direct: boolean }
  >();
  const directCalls = new WeakSet<object>();
  pi.on("tool_call", ({ toolName, parentToolCallId, input }) => {
    if (toolName === COMMAND_TOOL && !parentToolCallId) directCalls.add(input);
  });
  const unsubscribe = lifecycle.board.subscribe((_view, removed) => {
    for (const id of removed) origins.delete(Number(id));
  });
  const onOrigin = (task: number, session: ExtensionContext["sessionManager"]) => {
    const command = origins.get(task);
    if (command && onTaskOrigin(command.origin, session)) return command.capture;
  };
  let config: SubagentConfig | undefined;
  let loadingConfig: Promise<SubagentConfig> | undefined;
  let sessionContext: ExtensionContext | undefined;
  // Closing permissions later cannot establish who wrote the original opt-in.
  let trustProblem: string | undefined;
  function settingsSource(ctx: ExtensionContext) {
    const agentDir = getAgentDir();
    return {
      agentDir,
      onUntrusted(problem: string) {
        if (trustProblem || sessionSignal.aborted) return;
        trustProblem = printable(problem);
        const file = printable(settingsFile(agentDir));
        const cause = trustProblem.includes(file) ? trustProblem : `${file}: ${trustProblem}`;
        warnUser(
          ctx,
          `TaskCrew: managed commands are unavailable for this session because ${cause}. ` +
            "Review the settings, verify ownership, remove other users’ write access and check any links. " +
            "Then run /reload or restart Pi.",
        );
      },
    };
  }
  const settings = async (ctx: ExtensionContext) =>
    config ?? (loadingConfig ??= readConfig(settingsSource(ctx)).then((value) => (config ??= value)));
  function authorize(
    ctx: ExtensionContext,
    { commands, history }: SubagentConfig,
    bashActive = pi.getActiveTools?.().includes("bash") ?? false,
  ) {
    sessionSignal.throwIfAborted();
    const problem = trustProblem ?? history.problem;
    if (problem) throw new Error(`Managed commands cannot trust TaskCrew settings: ${problem}`);
    if (!commands.enabled) throw new Error("Managed commands are Off in TaskCrew settings.");
    return { commands, shell: localShell(pi, ctx, bashActive) };
  }
  function unavailableReason(ctx: ExtensionContext, value: SubagentConfig, bashActive?: boolean) {
    try {
      authorize(ctx, value, bashActive);
    } catch (error) {
      return (error as Error).message;
    }
  }
  function prepareLoadout({ declared }: ToolLoadout) {
    // Pi is still applying the turn's selection, so getActiveTools() can describe the previous one.
    const bashActive = declared.some(({ name }) => name === "bash");
    if (!sessionContext || !config || unavailableReason(sessionContext, config, bashActive) !== undefined) {
      return { hiddenDeclarations: MANAGED_TOOLS };
    }
  }

  pi.registerTool<typeof COMMAND_PARAMETERS, unknown>({
    name: COMMAND_TOOL,
    label: "Command",
    description:
      "Run one authorized non-interactive local command with TaskCrew. Returns a final result or a background acknowledgement. " +
      BACKGROUND_GUIDANCE,
    parameters: COMMAND_PARAMETERS,
    promptGuidelines: [GUIDANCE],
    prepareLoadout,
    renderShell: "self",
    renderCall: display.renderCall,
    renderResult: display.renderResult,
    async execute(_id, args, caller, _update, ctx) {
      const input = parseCommand(args);
      const signal = caller ? AbortSignal.any([caller, sessionSignal]) : sessionSignal;
      signal.throwIfAborted();
      await settings(ctx);
      signal.throwIfAborted();
      if (!pi.getActiveTools().includes(COMMAND_TOOL)) throw new Error("Managed commands are not active.");
      const {
        commands: { autoBackgroundSeconds },
        shell,
      } = authorize(ctx, config!);
      const cwd = resolve(ctx.cwd);
      const capture = createCommandOutput(logs);
      const { number, response, final } = lifecycle.start({
        kind: "shell",
        identity: { agent: "", task: input.command, title: commandTitle, cwd },
        signal,
        background: input.background ?? false,
        acknowledgeOnStart: true,
        timeoutMs: (input.timeout ?? DEFAULT_TIMEOUT_SECONDS) * 1000,
        ...(autoBackgroundSeconds !== "off" && { moveAfterMs: autoBackgroundSeconds * 1000 }),
        commandOutput: capture.info,
        onQueued(number) {
          const place = display.recordStart(args, number);
          pi.appendEntry(NUMBERS_ENTRY, describeNumbers(place, [number], input.background ?? false, input.command));
          const origin = taskOrigin(ctx.sessionManager);
          if (origin) origins.set(number, { origin, capture, direct: directCalls.has(args) });
        },
        run: (execution) => runCommand({ command: input.command, cwd, shell, capture }, execution),
      });
      const command = origins.get(number);
      const result = await response;
      if ("background" in result) {
        const text = JSON.stringify(result);
        if (command?.direct) {
          display.recordReceipt(args, command.origin, text);
          void final
            .then(({ status, durationMs, exitCode, error }) => {
              const summary = {
                status,
                ...(durationMs !== undefined && { durationMs }),
                ...(exitCode !== undefined && { exitCode }),
                ...(error !== undefined && { error }),
              };
              deliverCompletion(ctx, command.origin, { kind: "shell", number, capture, summary });
            })
            .catch(() => warnUser(ctx, "TaskCrew: could not report the background command outcome."));
        }
        return { content: [{ type: "text", text }], details: result };
      }
      const { status, exitCode, durationMs } = result;
      const excerpt = capture.excerpt(status === "completed");
      const text = formatCommandResult(number, result, capture.info, excerpt);
      return {
        content: [{ type: "text", text }],
        details: {
          task: number,
          status,
          exitCode,
          durationMs,
          ...capture.info,
          excerptTruncated: excerpt.truncated,
          moreAvailable: excerpt.moreAvailable,
        },
        isError: status !== "completed",
      };
    },
  });

  pi.registerTool<typeof OUTPUT_PARAMETERS, unknown>({
    name: OUTPUT_TOOL,
    label: "Command output",
    description:
      "Read retained output of a managed command from this session and branch by task number. Does not execute commands.",
    parameters: OUTPUT_PARAMETERS,
    prepareLoadout,
    async execute(_id, args, caller, _update, ctx) {
      caller?.throwIfAborted();
      sessionSignal.throwIfAborted();
      await settings(ctx);
      caller?.throwIfAborted();
      authorize(ctx, config!);
      if (!pi.getActiveTools().includes(OUTPUT_TOOL)) throw new Error("Managed command output is not active.");
      if (!isRecord(args) || Object.keys(args).some((key) => !Object.hasOwn(OUTPUT_PARAMETERS.properties, key))) {
        throw new Error("Expected a task number, optional line offset and optional line limit.");
      }
      const { task, offset, limit = COMMAND_OUTPUT_LIMITS.pageLines } = args;
      if (
        typeof task !== "number" ||
        !Number.isSafeInteger(task) ||
        task < 1 ||
        (offset !== undefined && (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 1)) ||
        typeof limit !== "number" ||
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > COMMAND_OUTPUT_LIMITS.pageLines
      ) {
        throw new Error(
          `Expected a positive task number and offset, with a line limit of 1–${COMMAND_OUTPUT_LIMITS.pageLines}.`,
        );
      }
      const capture = onOrigin(task, ctx.sessionManager);
      const view = capture && lifecycle.inspect(task);
      if (!capture || view?.kind !== "shell")
        throw new Error("No managed command output is available for that task here.");
      const { status } = view;
      const { text, ...page } = capture.page(offset, limit);
      const range = page.from === undefined ? "no retained lines in this page" : `lines ${page.from}–${page.to}`;
      const report = [
        `Command #${task} ${status}: ${range} (${page.total} total).`,
        page.missing && commandOutputNotice(page),
        page.longLineTruncated && "Long line truncated.",
        page.nextOffset !== undefined
          ? `Next offset: ${page.nextOffset}.`
          : page.moreAvailable && "More retained output available.",
        text,
      ]
        .filter(Boolean)
        .join("\n");
      return { content: [{ type: "text", text: report }], details: { task, status, ...page } };
    },
  });

  pi.on("session_start", async (_event, ctx) => {
    sessionContext = ctx;
    // Load before Pi's synchronous prepareLoadout. A failed read keeps both tools hidden and rejects calls.
    await settings(ctx).catch(() => undefined);
  });
  return {
    get config() {
      return config;
    },
    onOrigin,
    isDirect: (task: number) => origins.get(task)?.direct === true,
    unavailableReason,
    get trustProblem() {
      return trustProblem;
    },
    settingsSource,
    configure(value: SubagentConfig) {
      config = value;
    },
    async dispose() {
      unsubscribe();
      origins.clear();
      await logs.dispose();
    },
  };
}
