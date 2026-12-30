import { accessSync, constants, realpathSync } from "node:fs";
import { basename, isAbsolute, relative, resolve } from "node:path";
import {
  getAgentDir,
  getShellConfig,
  type ExtensionAPI,
  type ExtensionContext,
  type ShellConfig,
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
import { readConfig } from "./config.js";
import { isRecord } from "./events.js";
import type { TaskLifecycle } from "./lifecycle.js";
import { RUN_MARKER_VARIABLE, until } from "./process-ownership.js";
import { NUMBERS_ENTRY, onTaskOrigin, taskOrigin, type CallNumbers, type TaskOrigin } from "./transcript.js";
import { warnUser } from "./tool.js";
import type { SubagentConfig } from "./types.js";

const COMMAND_TOOL = "taskcrew_command";
const OUTPUT_TOOL = "taskcrew_output";
const MANAGED_TOOLS = [COMMAND_TOOL, OUTPUT_TOOL] as const;
const MANAGED_TOOLS_ENTRY = "taskcrew:managed-tools";
type ManagedTool = (typeof MANAGED_TOOLS)[number];
type ManagedToolState = "seen" | "suspended";
const GUIDANCE =
  "Use native bash for quick, routine work. Prefer taskcrew_command for local commands that may take a long time, " +
  "produce substantial output, or need inspection, cancellation or moving to the background. Start in the foreground " +
  "unless background execution was requested or independent work can proceed. Wait for the final result before dependent " +
  "work; a background acknowledgement is not completion. Never retry a denied managed command with another tool.";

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

const APPROVAL_CONTROLS = /[\p{C}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u;

function escapedApproval(value: string) {
  // Removing controls would approve a different string from the one Bash receives.
  if (!APPROVAL_CONTROLS.test(value)) return;
  return JSON.stringify(value).replace(new RegExp(APPROVAL_CONTROLS, "gu"), (character) =>
    character
      .split("")
      .map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`)
      .join(""),
  );
}

function localShell(pi: ExtensionAPI, ctx: ExtensionContext, bashActive: boolean): ShellConfig {
  if (ctx.mode !== "tui" || !ctx.hasUI || !["linux", "darwin", "win32"].includes(process.platform)) {
    throw new Error("Managed commands require a compatible local Pi terminal session.");
  }
  if (process.env[RUN_MARKER_VARIABLE] !== undefined || !ctx.isProjectTrusted?.()) {
    throw new Error("Managed commands are unavailable in restricted helpers or untrusted projects.");
  }
  const bash = pi.getAllTools?.().find(({ name }) => name === "bash");
  // Pi gives SDK base tool overrides a built-in source path but drops their prompt guidelines.
  if (!bashActive || bash?.sourceInfo?.path !== "builtin:bash" || !bash.promptGuidelines?.length) {
    throw new Error("Managed commands require Pi's native Bash tool to be active and not replaced.");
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
  deliverCompletion: ReturnType<typeof createCompletionDelivery>,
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
  const settings = async () =>
    config ?? (loadingConfig ??= readConfig({ agentDir: getAgentDir() }).then((value) => (config ??= value)));
  function authorize(
    ctx: ExtensionContext,
    { commands, history }: SubagentConfig,
    bashActive = pi.getActiveTools?.().includes("bash") ?? false,
  ) {
    sessionSignal.throwIfAborted();
    if (history.problem) throw new Error(`Managed commands cannot trust TaskCrew settings: ${history.problem}`);
    if (commands.permission === "off") throw new Error("Managed commands are Off in TaskCrew settings.");
    return { commands, shell: localShell(pi, ctx, bashActive) };
  }
  async function check(ctx: ExtensionContext) {
    sessionSignal.throwIfAborted();
    return authorize(ctx, await settings());
  }
  function available(bashActive?: boolean) {
    if (!sessionContext || !config) return false;
    try {
      authorize(sessionContext, config, bashActive);
      return true;
    } catch {
      return false;
    }
  }
  function prepareLoadout({ declared }: ToolLoadout) {
    if (!available(declared.some(({ name }) => name === "bash"))) return { hiddenDeclarations: MANAGED_TOOLS };
  }

  pi.registerTool<typeof COMMAND_PARAMETERS, unknown>({
    name: COMMAND_TOOL,
    label: "Command",
    description:
      "Run one authorized non-interactive local command with TaskCrew. Returns a final result or a background acknowledgement.",
    parameters: COMMAND_PARAMETERS,
    promptGuidelines: [GUIDANCE],
    defaultActive: false,
    prepareLoadout,
    async execute(_id, args, caller, _update, ctx) {
      const input = parseCommand(args);
      if (!pi.getActiveTools().includes(COMMAND_TOOL)) throw new Error("Managed commands are not active.");
      const signal = caller ? AbortSignal.any([caller, sessionSignal]) : sessionSignal;
      const { commands } = await check(ctx);
      signal.throwIfAborted();
      const cwd = resolve(ctx.cwd);
      if (commands.permission === "ask") {
        const directory = escapedApproval(cwd);
        const command = escapedApproval(input.command);
        const message = [
          directory === undefined ? `Working directory: ${cwd}` : `Working directory (escaped): ${directory}`,
          command === undefined ? input.command : `Command (escaped):\n${command}`,
        ].join("\n\n");
        const approved = await until(ctx.ui.confirm("Run managed command?", message, { signal }), signal);
        if (approved !== true) throw new Error("Managed command approval was not granted.");
      }
      signal.throwIfAborted();
      const current = await check(ctx);
      signal.throwIfAborted();
      if (
        commands.permission !== current.commands.permission ||
        !pi.getActiveTools().includes(COMMAND_TOOL) ||
        relative(cwd, ctx.cwd) !== ""
      ) {
        throw new Error("Managed command authorization changed before launch.");
      }
      const { autoBackgroundSeconds } = current.commands;
      const capture = createCommandOutput(logs);
      const { number, response, final } = lifecycle.start({
        kind: "shell",
        identity: { agent: "Command", task: input.command },
        signal,
        background: input.background ?? false,
        acknowledgeOnStart: true,
        timeoutMs: (input.timeout ?? DEFAULT_TIMEOUT_SECONDS) * 1000,
        ...(autoBackgroundSeconds !== "off" && { moveAfterMs: autoBackgroundSeconds * 1000 }),
        commandOutput: capture.info,
        run: (execution) => runCommand({ command: input.command, cwd, shell: current.shell, capture }, execution),
      });
      pi.appendEntry<CallNumbers>(NUMBERS_ENTRY, { place: undefined, numbers: [number] });
      const origin = taskOrigin(ctx.sessionManager);
      const direct = directCalls.has(args);
      if (origin) origins.set(number, { origin, capture, direct });
      const result = await response;
      if ("background" in result) {
        if (origin && direct) {
          void final
            .then(({ status, durationMs, exitCode, error }) => {
              const summary = {
                status,
                ...(durationMs !== undefined && { durationMs }),
                ...(exitCode !== undefined && { exitCode }),
                ...(error !== undefined && { error }),
              };
              deliverCompletion(ctx, origin, { kind: "shell", number, capture, summary });
            })
            .catch(() => warnUser(ctx, "TaskCrew: could not report the background command outcome."));
        }
        return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
      }
      const { status, exitCode, durationMs } = result;
      const excerpt = capture.excerpt(status === "completed");
      const text = formatCommandResult(number, result, capture.info, excerpt);
      return {
        content: [{ type: "text", text }],
        details: { task: number, status, exitCode, durationMs, ...capture.info, excerptTruncated: excerpt.truncated },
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
    defaultActive: false,
    prepareLoadout,
    async execute(_id, args, caller, _update, ctx) {
      caller?.throwIfAborted();
      await check(ctx);
      sessionSignal.throwIfAborted();
      caller?.throwIfAborted();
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
        commandOutputNotice({ ...page, truncated: capture.info.truncated }),
        page.longLineTruncated && "Long line truncated.",
        page.nextOffset !== undefined
          ? `Next offset: ${page.nextOffset}.`
          : page.moreAvailable && "Earlier retained output available.",
        text,
      ]
        .filter(Boolean)
        .join("\n");
      return { content: [{ type: "text", text: report }], details: { task, status, ...page } };
    },
  });

  async function reconcile(_event: unknown, ctx: ExtensionContext) {
    sessionContext = ctx;
    await settings().catch(() => undefined);
    const allowed = available();
    const active = pi.getActiveTools?.() ?? [];
    const next = new Set(active);
    const registered = allowed ? pi.getAllTools().map(({ name }) => name) : [];
    const branch = ctx.sessionManager.getBranch();
    const changes: Partial<Record<ManagedTool, ManagedToolState>> = {};
    for (const name of MANAGED_TOOLS) {
      let state: ManagedToolState | undefined;
      for (const entry of branch) {
        if (entry.type === "custom" && entry.customType === MANAGED_TOOLS_ENTRY && isRecord(entry.data)) {
          const recorded = entry.data[name];
          if (recorded === "seen" || recorded === "suspended") state = recorded;
        } else if (entry.type === "message" && entry.message.role === "system") {
          if (entry.message.toolsAdded?.some((tool) => tool.name === name)) state = "seen";
          // Pi also records removals caused by our own suspension without identifying the source.
          if (state === undefined && entry.message.toolsRemoved?.some((tool) => tool.name === name)) state = "seen";
        }
      }
      if (allowed) {
        if (state !== "seen" && registered.includes(name)) next.add(name);
        if (next.has(name) && state !== "seen") changes[name] = "seen";
      } else if (next.delete(name)) {
        changes[name] = "suspended";
      }
    }
    if (next.size !== active.length) pi.setActiveTools([...next]);
    // A tool can be removed before its first request, without a corresponding Pi transcript entry.
    if (Object.keys(changes).length) pi.appendEntry(MANAGED_TOOLS_ENTRY, changes);
  }
  pi.on("session_start", reconcile);
  pi.on("session_tree", reconcile);
  return {
    onOrigin,
    isDirect: (task: number) => origins.get(task)?.direct === true,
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
