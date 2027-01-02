import { randomUUID } from "node:crypto";
import {
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
  type ExtensionToolContext,
  type ExtensionUIContext,
  type MessageStartEvent,
  type MessageUpdateEvent,
} from "@earendil-works/pi-coding-agent";
import {
  Container,
  getKeybindings,
  isKeyRelease,
  matchesKey,
  Spacer,
  Text,
  TuiMainScreen,
  visibleWidth,
  type Component,
  type OverlayHandle,
} from "@earendil-works/pi-tui";
import { registerManagedCommand } from "./src/command.js";
import { createCompletionDelivery, sessionIdle } from "./src/completion.js";
import { DEFAULT_CONFIG, loadConfig } from "./src/config.js";
import { registerTaskControl } from "./src/control.js";
import { isRecord } from "./src/events.js";
import { cleanupHistory } from "./src/history-cleanup.js";
import { createInspector } from "./src/inspector.js";
import { createTaskLifecycle, type TaskLifecycle } from "./src/lifecycle.js";
import {
  commandTitle,
  createLiveArea,
  describeCall,
  dispatchLine,
  outcomesOf,
  refreshElapsedTimes,
  renderBackgroundReceipt,
  renderCall,
  renderCallResult,
  renderCommandResult,
  renderCompletion,
  renderGroup,
  renderProgress,
  resultText,
  unchangedDetails,
  waitingForSlot,
  type CallLabel,
  type DispatchPhase,
  type TaskView,
} from "./src/renderer.js";
import { createScheduler } from "./src/scheduler.js";
import { openSettings } from "./src/settings.js";
import { onTaskOrigin, taskOrigin, type TaskOrigin } from "./src/task-origin.js";
import {
  createSubagentTool,
  createTaskBoard,
  SUBAGENT_TOOL,
  warnUser,
  type ToolContext,
  type ToolProgress,
  type ToolUpdate,
} from "./src/tool.js";
import {
  COMPLETION_MESSAGE,
  completionEntries,
  completionForDisplay,
  describeNumbers,
  describeOutcomes,
  describeStart,
  GROUP_ENTRY,
  HISTORY_ENTRY,
  isSavedRun,
  lastTaskNumber,
  latestReplyId,
  latestResults,
  NUMBERS_ENTRY,
  OUTCOMES_ENTRY,
  recordedCommands,
  recordedNumbers,
  savedResults,
  savedTasks,
  sharesIdWithOtherTool,
  shownTurns,
  ungroupedTurns,
  type CallPlace,
  type CompletionStatus,
} from "./src/transcript.js";
import { COMMAND_TOOL, isLive, type SubagentConfig } from "./src/types.js";
import { FINAL_STATUSES, listIn, REPLY_WITHHELD, valueIn, withholdReply, type Dispatch } from "./src/verification.js";
import { isRandomUUID } from "./src/windows-scratch-lease.js";
import { reclaimCompilerScratch } from "./src/windows-scratch.js";

type SubagentTool = ReturnType<typeof createSubagentTool>;

const LIVE_AREA = "subagents";
const TASKCREW_COMMAND = "taskcrew";
const TASKCREW_COMMAND_DESCRIPTION = "Inspect TaskCrew tasks or configure TaskCrew with /taskcrew settings.";
const SETTINGS_ARGUMENT = { value: "settings", label: "settings", description: "Configure TaskCrew" };
const suggestsSettings = (prefix: string) =>
  prefix !== SETTINGS_ARGUMENT.value && SETTINGS_ARGUMENT.value.startsWith(prefix);
const COMPLETION_WAKE = "--internal-completion-wake";
const wakePattern = new RegExp(`^/${TASKCREW_COMMAND}(?::\\d+)? ${COMPLETION_WAKE}=(.+)$`);

const SHARED_ID_WARNING =
  "Warning: another tool's call has the same ID, so Pi's own rows above may show wrong, missing or duplicate results.";

interface RepliedCall {
  args: object;
  isSubagent: boolean;
  /** The numbers of its tasks, once it is certain which of them run. */
  numbers?: number[];
}

interface StartedCall {
  place: CallPlace;
  toolName: string;
  toolCallId: string;
  isSubagent: boolean;
  ended?: boolean;
  phase?: DispatchPhase;
  tasks: TaskView[];
  /** Whether execution, rather than the transcript fallback, accounts for this call. */
  isRecorded: boolean;
  hasResult: boolean;
  isBackground?: boolean;
  startedInBackground?: boolean;
  acknowledgement?: { origin: TaskOrigin; text: string };
  /** Whether the inspector has the result that Pi saved. */
  isFinalized: boolean;
}

interface DispatchFrame {
  width: number;
  height: number;
  identity: string;
  labels: string[];
  blocks: (readonly string[])[];
  rows: string[];
}

interface View extends Pick<Component, "render"> {
  ready?: Promise<void>;
  handleInput(data: string): void;
  dispose?(): void;
}

type CustomArguments = Parameters<Parameters<ExtensionUIContext["custom"]>[0]>;

interface ViewHost {
  tui: CustomArguments[0];
  theme: CustomArguments[1];
  keybindings: CustomArguments[2];
  height(): number;
  close(): void;
}

/** Fullscreen keeps one row for the transcript and up to three for Pi's footer: the third holds extension statuses. */
const RESERVED_ROWS = 4;
const VIEW_OVERLAY = { width: "100%", anchor: "bottom-left" } as const;

/**
 * The rows an overlay can cover in regular mode. The terminal cannot scroll back down when Pi's content gets shorter, so
 * the top rows then hold lines that Pi counts as scrolled off, and drawing there makes it clear the scrollback.
 */
function coverableRows(tui: TuiMainScreen): number {
  const { columns, rows } = tui.terminal;
  const { previousWidth, previousHeight, previousViewportTop } = tui.captureRenderState();
  if (columns !== previousWidth || rows !== previousHeight) return rows;
  const viewportTop = Math.max(0, tui.render(columns).length - rows);
  return Math.max(1, rows - Math.max(0, previousViewportTop - viewportTop));
}

/** Outlives a replaced session, because the scratch belongs to none, so it takes what it needs from the context now. */
async function recoverCompilerScratch({ hasUI, ui }: ExtensionContext): Promise<void> {
  // An error message could name paths. What is left waits for the next start.
  const { unverified } = await reclaimCompilerScratch().catch(() => ({ unverified: 0 }));
  if (unverified === 0) return;
  warnUser({ hasUI, ui }, `TaskCrew: ${unverified} leftover compiler folder(s) could not be verified or removed.`);
}

export default function subagentExtension(
  pi: ExtensionAPI,
  { lifecycle: injected }: { lifecycle?: TaskLifecycle | Pick<TaskLifecycle, "shutdown"> } = {},
): void {
  const lifecycle = injected && "startBatch" in injected ? injected : createTaskLifecycle({ board: createTaskBoard() });
  const { board } = lifecycle;
  const sessionController = new AbortController();
  registerTaskControl(pi, lifecycle, sessionController.signal);
  const wakeArgs = `${COMPLETION_WAKE}=${randomUUID()}`;
  let completionWake: ((ctx: ExtensionCommandContext) => Promise<void>) | undefined;
  const taskcrewCommand = () =>
    pi
      .getCommands()
      .find(
        ({ name, source, description }) =>
          source === "extension" &&
          description === TASKCREW_COMMAND_DESCRIPTION &&
          (name === TASKCREW_COMMAND || name.startsWith(`${TASKCREW_COMMAND}:`)),
      );
  const completions = createCompletionDelivery(pi, sessionController.signal, (wake) => {
    if (completionWake) return;
    // Pi emits no event when a tree guard cancels navigation, and waitForIdle is only available to commands.
    const command = taskcrewCommand();
    if (!command) return;
    completionWake = wake;
    pi.sendUserMessage(`/${command.name} ${wakeArgs}`, { expandPromptTemplates: true });
  });
  // Reload can change a colliding command's invocation name while Pi defers the wake during settlement.
  pi.on("input", ({ source, text }) => {
    if (source === "extension" && isRandomUUID(wakePattern.exec(text)?.[1] ?? "")) return { action: "handled" };
  });
  let session: { tool: Promise<SubagentTool>; calls: Set<Promise<unknown>> } | undefined;
  let closeView: (() => void) | undefined;
  let boardSettings = DEFAULT_CONFIG.board;
  /**
   * The saved session, while the terminal interface shows it. Pi draws a session that it switches to before it emits
   * session_start, so what depends on this is decided when a component renders.
   */
  let shownSession: ExtensionContext["sessionManager"] | undefined;
  /** The calls of the current parent turn, in submission order. Those to other tools count too, but have no tasks. */
  let startedCalls: StartedCall[] = [];
  let preflight: StartedCall | undefined;
  let pendingInput: StartedCall | undefined;
  /** The calls of the latest turn that ran a task, also once it has ended. */
  let currentRun: StartedCall[] = [];
  /** The calls by other tools that still run. The session gets the outcomes of a batch only once all of it has ended. */
  const nestedCalls = new Set<Pick<StartedCall, "tasks">>();
  /**
   * By arguments, because Pi passes the same object to the tool_call event of a call and to its execution. A call by
   * another tool has an entry without a value.
   */
  const callsByInput = new WeakMap<object, StartedCall | undefined>();
  /** What the label of a call shows, by the arguments that Pi draws its row with. */
  const labelsByArgs = new WeakMap<object, CallLabel>();
  const commandCalls = new WeakMap<object, StartedCall>();
  const commandLabels = new Map<number, string>();
  const dispatches = new WeakMap<object, Dispatch & { started?: boolean }>();
  /** Background tasks follow the branch where they started, even if they settle on another one. */
  const taskOrigins = new Map<string, TaskOrigin>();
  const directBackgroundCrew = new Set<string>();
  const pendingHistory: { origin: TaskOrigin; type: string; data: unknown }[] = [];
  /** All tool calls of the parent's latest reply, as Pi draws them. */
  let repliedCalls: RepliedCall[] = [];
  let detachShortcut: (() => void) | undefined;
  /** The IDs of the saved entries in the groups drawn so far. A group draws itself again once this is another set. */
  let drawnEntries = new Set<string>();
  let regular: TuiMainScreen | undefined;

  // In regular mode a phase change above the viewport makes Pi erase terminal scrollback.
  // Leave those dispatch labels as printed; the board and results still show the latest state.
  function dispatchRows(
    state: { dispatch?: DispatchFrame },
    width: number,
    identity: string,
    labels: string[],
    wrap: boolean,
  ) {
    const height = regular?.terminal.rows ?? 0;
    const last = state.dispatch;
    const prior = last?.width === width && last.height === height && last.identity === identity ? last : undefined;
    if (prior && prior.labels.length === labels.length && labels.every((label, i) => label === prior.labels[i])) {
      return prior.rows;
    }
    let frame: ReturnType<TuiMainScreen["captureRenderState"]> | undefined;
    const blocks = labels.map((label, i) => {
      const printed = prior?.blocks[i];
      if (regular && printed?.length) {
        frame ??= regular.captureRenderState();
        const start = frame.previousLines.lastIndexOf(printed[0]!);
        if (start >= 0 && start < frame.previousViewportTop) return printed;
      }
      return wrap ? new Text(label, 0, 0).render(width) : [label];
    });
    const rows = blocks.flat();
    state.dispatch = { width, height, identity, labels, blocks, rows };
    return rows;
  }

  // Pi can construct restored tool rows before session_start. Only hide results once the transcript owns them.
  function inlineResult(args: object, executionStarted: boolean, details: unknown, draw: Component["render"]) {
    return {
      render(width: number) {
        if (shownSession && (executionStarted || details !== undefined || isSavedRun(shownSession, args))) return [];
        return draw(width);
      },
      invalidate() {},
    };
  }

  const commands = registerManagedCommand(pi, sessionController.signal, lifecycle, completions.deliver, {
    recordStart(input, number) {
      const call = callsByInput.get(input);
      if (!call) return;
      preflight = undefined;
      // The output getters retain the capture even after the board evicts the command.
      const { commandOutput: _capture, ...task } = board.get(String(number))!;
      call.tasks = [task];
      commandLabels.set(number, task.task);
      const args = repliedCalls[call.place.position]?.args;
      if (args) dispatches.set(args, { numbers: [number], command: task.task, background: task.mode === "background" });
      currentRun = startedCalls;
      return call.place;
    },
    recordReceipt(input, origin, text) {
      const call = callsByInput.get(input);
      if (call) call.acknowledgement = { origin, text };
    },
    renderCall(args, theme, { state, argsComplete }) {
      return {
        render(width) {
          const call = commandCalls.get(args);
          const snapshot = call?.tasks[0];
          const task = snapshot && (board.get(snapshot.id) ?? snapshot);
          const dispatch = dispatches.get(args);
          const historical = !call && !repliedCalls.some((reply) => reply.args === args);
          const started = task?.startedAt !== undefined || dispatch?.started;
          const action = started
            ? "Started command"
            : call?.phase === "Denied"
              ? "Denied command"
              : call?.phase === "Awaiting approval"
                ? "Awaiting approval · Command"
                : call?.phase === "Not started" || (task && !isLive(task))
                  ? "Command not started"
                  : historical
                    ? "Command"
                    : "Preparing command";
          const name =
            dispatch?.command ??
            (dispatch
              ? `#${dispatch.numbers[0]}`
              : !historical && typeof args.command === "string"
                ? args.command
                : "…");
          const line = dispatchLine(action, name, commandTitle, theme, width);
          const bg = dispatch?.background && started && visibleWidth(line) + 4 <= width;
          const rows = [line + (bg ? theme.fg("accent", "  BG") : "")];
          return argsComplete ? dispatchRows(state, width, name, rows, false) : rows;
        },
        invalidate() {},
      };
    },
    renderResult(result, { expanded }, theme, { args, executionStarted, keyText }) {
      const details = valueIn(result, "details");
      return inlineResult(args, executionStarted, details, (width) =>
        renderCommandResult(result, dispatches.get(args), expanded, theme, keyText("app.tools.expand")).render(width),
      );
    },
  });

  const currentIds = () => currentRun.flatMap(({ tasks }) => tasks.map(({ id }) => id));
  const backgroundIsLive = (task: TaskView) => task.mode === "background" && isLive(task);

  const shortcutTaken = (shortcut: SubagentConfig["backgroundShortcut"], keybindings = getKeybindings()) =>
    Object.entries(keybindings.getResolvedBindings()).some(
      ([action, keys]) =>
        // Model ordering and tree navigation have their own views, not the editor.
        !action.startsWith("app.models.") &&
        !action.startsWith("app.tree.") &&
        [keys].flat().some((key) => key?.toLowerCase() === shortcut),
    );

  function moveForeground(ctx: ExtensionContext, target?: number) {
    const moved = new Set<number>();
    for (const task of board.list()) {
      const number = Number(task.id);
      if ((target !== undefined && target !== number) || moved.has(number) || !visibleTask(task, ctx.sessionManager))
        continue;
      const targets = lifecycle.moveTargets(number);
      if (targets.length && lifecycle.move(number)) targets.forEach((id) => moved.add(id));
    }
    const waiting = startedCalls.filter(({ ended, tasks }) => !ended && !tasks.some(({ id }) => moved.has(Number(id))));
    const other = waiting.some(({ toolName }) => toolName !== SUBAGENT_TOOL.name && toolName !== COMMAND_TOOL);
    const blocker = other
      ? " Pi is still waiting for another tool."
      : waiting.some(({ phase }) => phase === "Awaiting approval")
        ? " Pi is still waiting for approval."
        : waiting.length
          ? " Pi is still waiting for TaskCrew."
          : "";
    ctx.ui.notify(
      (moved.size
        ? `Moved ${moved.size} ${moved.size === 1 ? "task" : "tasks"} to the background without restarting.`
        : "No eligible foreground tasks.") + blocker,
      "info",
    );
  }

  async function removeExpiredHistory(ctx: ExtensionContext): Promise<void> {
    const source = commands.settingsSource(ctx);
    // The first tool call reports broken settings. Until they are fixed, how long to keep history is unknown.
    const config = await loadConfig(source).catch(() => undefined);
    if (!config) return;
    const { retentionDays, problem } = config.history;
    await cleanupHistory({
      agentDir: source.agentDir,
      retentionDays,
      problem,
      onWarning: (message) => warnUser(ctx, message),
    });
  }

  /** Created on first use, so broken settings are reported by the tool call rather than at startup. */
  function openSession(ctx: ExtensionContext) {
    const source = commands.settingsSource(ctx);
    const tool = loadConfig(source).then((config) => {
      boardSettings = config.board;
      return createSubagentTool({
        agentDir: source.agentDir,
        config,
        scheduler: createScheduler({ maxConcurrency: config.maxConcurrency }),
        signal: sessionController.signal,
        lifecycle,
      });
    });
    tool.catch(() => {
      if (session?.tool === tool) session = undefined;
    });
    return { tool, calls: new Set<Promise<unknown>>() };
  }

  async function applySettings(config: SubagentConfig) {
    commands.configure(config);
    // The session can still be reading what the file had before.
    const tool = await session?.tool.catch(() => undefined);
    tool?.configure(config);
    boardSettings = config.board;
  }

  function dispatchPhase(task: TaskView | undefined, phase: DispatchPhase = "Preparing"): DispatchPhase {
    if (task?.dispatched || task?.status === "completed") return "Dispatched";
    if (task?.status === "cancelled") return "Cancelled";
    if (task?.status === "failed") return "Not started";
    if (task && waitingForSlot(task)) return "Queued";
    return phase;
  }

  /**
   * Pi clears the scrollback if a row changes that has scrolled off. So the labels of a reply end before the first task
   * that needs a number but can still turn out not to run. Only the rows of another tool do not wait, so the tasks before
   * those have the numbers from the start that they get if all of them run.
   */
  function labelCalls() {
    const lastOther = repliedCalls.findLastIndex(({ isSubagent }) => !isSubagent);
    let number = board.lastNumber;
    let isHeld = false;
    for (const [index, { args, isSubagent, numbers }] of repliedCalls.entries()) {
      if (!isSubagent) continue;
      const tasks = listIn(args, "tasks") ?? [args];
      const canWait = !numbers && index > lastOther;
      const held = canWait ? tasks.findIndex((task) => !valueIn(task, "title")) : -1;
      const call = startedCalls[index];
      const pending = call?.phase === "Awaiting approval";
      const phases = tasks.map((_, index) => dispatchPhase(call?.tasks[index], call?.phase));
      labelsByArgs.set(args, {
        phases,
        startedInBackground: call?.startedInBackground === true,
        numbers: numbers ?? (pending ? [] : tasks.map(() => ++number)),
        shown: pending ? tasks.length : isHeld ? 0 : held < 0 ? tasks.length : held,
      });
      isHeld ||= held >= 0;
    }
  }

  function showApproval(call: StartedCall, phase: DispatchPhase) {
    if (call.ended) return;
    call.phase = phase;
    if (call.isSubagent) labelCalls();
  }

  /** Without numbers, the call gets no tasks. */
  function settleNumbers(position: number, numbers: number[] = []) {
    const call = repliedCalls[position];
    // Another extension can add calls to a reply once it has streamed.
    if (!call) return;
    call.numbers = numbers;
    labelCalls();
  }

  function visibleTask({ id, kind }: TaskView, manager: ExtensionContext["sessionManager"]) {
    if (kind === "shell") return !!commands.onOrigin(Number(id), manager);
    const origin = taskOrigins.get(id);
    return !origin || onTaskOrigin(origin, manager);
  }

  function recordHistory(ctx: ToolContext, origin: TaskOrigin, type: string, data: unknown) {
    if (sessionController.signal.aborted) return;
    if (onTaskOrigin(origin, ctx.sessionManager)) pi.appendEntry(type, data);
    else pendingHistory.push({ origin, type, data });
  }

  /**
   * The tasks of the current branch that saved their history. Until Pi has saved the result of a call, the call itself
   * tells more of its tasks than the session does.
   */
  function sessionTasks(): TaskView[] {
    const unsaved = startedCalls.flatMap(({ isFinalized, tasks }) => (isFinalized ? [] : tasks));
    const nested = [...nestedCalls].flatMap(({ tasks }) => tasks.map(withholdReply));
    const saved = shownSession ? savedTasks(shownSession) : [];
    return saved.map((task) => [...unsaved, ...nested].find(({ id }) => id === task.id) ?? task);
  }

  /**
   * Pi has no event for a saved result, and other extensions can change it until then. But Pi saves it before the redraw
   * that it requests for the result, so the inspector calls this whenever it is drawn.
   */
  function finalizeSavedCalls(session: ExtensionContext["sessionManager"]) {
    if (!startedCalls.some(({ isSubagent, hasResult, isFinalized }) => isSubagent && hasResult && !isFinalized)) return;
    const subagentCalls = startedCalls.filter(({ isSubagent }) => isSubagent);
    for (const [index, result] of latestResults(session).entries()) {
      const call = subagentCalls[index]!;
      if (call.isFinalized) continue;
      call.isFinalized = true;
      if (!call.isBackground) board.finalize(call.tasks, result);
    }
  }

  pi.registerTool<typeof SUBAGENT_TOOL.parameters, unknown>({
    ...SUBAGENT_TOOL,
    async execute(
      toolCallId: string,
      params: object,
      signal: AbortSignal | undefined,
      onUpdate: ToolUpdate | undefined,
      ctx: ExtensionToolContext,
    ) {
      sessionController.signal.throwIfAborted();
      session ??= openSession(ctx);
      const { tool, calls } = session;
      const started = callsByInput.get(params);
      if (started) preflight = undefined;
      const args = started && repliedCalls[started.place.position]?.args;
      // Pi announces every call that it runs. Any other one belongs to no session that could hold entries.
      const isAnnounced = callsByInput.has(params);
      const nested: Pick<StartedCall, "tasks"> = { tasks: [] };
      if (!started) nestedCalls.add(nested);
      let taskIds: string[] = [];
      let origin: TaskOrigin | undefined;
      const historyIds = new Set<string>();
      // Other extensions can change what they get in place, so they get copies.
      const reportProgress: ToolUpdate = (update) => {
        const { tasks } = update.details;
        const isFirst = taskIds.length === 0;
        const isBackground = tasks[0]?.mode === "background";
        if (isFirst) {
          taskIds = tasks.map(({ id }) => id);
          if (started) {
            started.startedInBackground = isBackground;
            settleNumbers(started.place.position, taskIds.map(Number));
          }
        }
        if (started) {
          started.tasks = tasks;
          if (isFirst) currentRun = startedCalls;
          const label = args && labelsByArgs.get(args);
          const previous = label?.phases;
          if (args && label && previous) {
            const phases = previous.map((_, i) => dispatchPhase(tasks[i], started.phase));
            if (phases.some((phase, i) => phase !== previous[i])) labelsByArgs.set(args, { ...label, phases });
          }
        } else if (isFirst || !isBackground) nested.tasks = tasks;
        if (origin) {
          for (const task of tasks) {
            if (!task.history || historyIds.has(task.id)) continue;
            historyIds.add(task.id);
            recordHistory(ctx, origin, HISTORY_ENTRY, describeStart(task));
          }
        }
        if (isBackground) return;
        // The parent's conversation gets no more of the activity than its row shows.
        const reported = tasks.map(({ history: _history, lastTool: _lastTool, ...task }) => ({
          ...task,
          tools: task.tools.map(({ name, state }) => ({ name, state })),
        }));
        const text = renderProgress(reported, { now: Date.now() }).join("\n");
        onUpdate?.(
          structuredClone({ content: [{ type: "text", text }], details: { ...update.details, tasks: reported } }),
        );
      };
      const call = tool
        .then((ready) =>
          ready.execute(
            toolCallId,
            params,
            signal,
            reportProgress,
            ctx,
            isAnnounced && !started,
            (final) => {
              if (started) {
                started.isBackground = true;
                taskIds.forEach((id) => directBackgroundCrew.add(id));
              }
              const home = origin;
              if (!home) return;
              for (const id of taskIds) taskOrigins.set(id, home);
              const delivery = started
                ? completions.deliver(
                    ctx,
                    home,
                    final.then((result) => ({
                      kind: "agent",
                      result,
                      ...(historyIds.size > 0 && { historyPlace: started.place }),
                    })),
                  )
                : final.then((result) => {
                    // Only the calling tool decides what it discloses from nested work.
                    if (historyIds.size > 0) {
                      recordHistory(ctx, home, OUTCOMES_ENTRY, describeOutcomes(undefined, outcomesOf(result.details)));
                    }
                  });
              const recording = delivery
                .catch(() => warnUser(ctx, "TaskCrew: could not record background crew outcomes."))
                .finally(() => calls.delete(recording));
              calls.add(recording);
            },
            (phase) => started && showApproval(started, phase),
            // Record the number entry as the branch anchor, not an ancestor shared by sibling branches.
            (numbers, background) => {
              if (!isAnnounced) return;
              pi.appendEntry(NUMBERS_ENTRY, describeNumbers(started?.place, numbers, background));
              origin = taskOrigin(ctx.sessionManager);
              if (started) return origin;
            },
          ),
        )
        .then((result) => {
          if (started) started.isRecorded = true;
          if ("background" in result.details) {
            if (started && origin) started.acknowledgement = { origin, text: result.content[0]!.text };
            return result;
          }
          // The conversation has no result of a call by another tool, but its tasks can have a saved history.
          if (started || historyIds.size > 0) {
            pi.appendEntry(OUTCOMES_ENTRY, describeOutcomes(started?.place, outcomesOf(result.details)));
          }
          const leaf = shownSession && taskOrigin(shownSession);
          if (leaf) taskIds.forEach((id) => taskOrigins.set(id, leaf));
          return structuredClone({ ...result, details: { ...result.details, place: started?.place } });
        });
      calls.add(call);
      try {
        return await call;
      } finally {
        calls.delete(call);
        nestedCalls.delete(nested);
        if (started?.tasks.length === 0) settleNumbers(started.place.position);
      }
    },
    // Pi's own frame changes color when a call finishes, which would redraw a label that has scrolled off.
    renderShell: "self",
    renderCall(args, theme, { expanded, state, argsComplete }) {
      let lines: string[] | undefined;
      let row: Text | undefined;
      let drawnWith: CallLabel | undefined;
      return {
        render(width) {
          const label = labelsByArgs.get(args);
          if (!lines || drawnWith !== label) {
            drawnWith = label;
            lines = renderCall(args as Record<string, unknown>, { expanded, theme, ...label });
            row = undefined;
          }
          if (regular && argsComplete && !expanded && label?.numbers) {
            return dispatchRows(state, width, label.numbers.join(","), lines, true);
          }
          delete state.dispatch;
          row ??= new Text(lines.join("\n"), 0, 0);
          return row.render(width);
        },
        invalidate() {},
      };
    },
    renderResult(result, { expanded, isPartial }, theme, { args, executionStarted, isError }) {
      const { content } = result;
      const details = valueIn(result, "details");
      const verified = () => unchangedDetails({ content, details, isError });
      const lines = (width: number) =>
        isPartial
          ? renderProgress((details as ToolProgress["details"]).tasks, { now: Date.now() })
          : renderCallResult({ content, details: verified(), isError }, { expanded, theme, width });
      return inlineResult(args, executionStarted, details, (width) =>
        new Text(lines(width).join("\n"), 0, 0).render(width),
      );
    },
  });

  pi.registerMessageRenderer(COMPLETION_MESSAGE, (message, options, theme) => {
    let leaf: string | null | undefined;
    let component: Component | undefined;
    return {
      render(width) {
        const next = shownSession?.getLeafId();
        if (!component || leaf !== next) {
          leaf = next;
          const record = shownSession && completionForDisplay(shownSession.getBranch(), message, commandLabels);
          component = renderCompletion(message, options, theme, record);
        }
        return component.render(width);
      },
      invalidate() {},
    };
  });
  pi.registerEntryRenderer(GROUP_ENTRY, (entry, { expanded, keyText }, theme) => {
    const shortcut = keyText("app.tools.expand");
    function draw(session: ExtensionContext["sessionManager"]): Component {
      const groups = new Container();
      for (const turn of shownTurns(session, entry)) {
        turn.entries.forEach(({ id }) => drawnEntries.add(id));
        const results = savedResults(turn);
        const lines = results.flatMap(({ background }) =>
          background ? [renderBackgroundReceipt(background, theme)] : [],
        );
        const foreground = results.filter(({ background }) => background === undefined);
        if (groups.children.length > 0) groups.addChild(new Spacer(1));
        if (lines.length) groups.addChild(new Text(lines.join("\n"), 0, 0));
        const warning = sharesIdWithOtherTool(turn) ? theme.fg("warning", SHARED_ID_WARNING) : undefined;
        if (foreground.length) {
          groups.addChild(
            resultText((width) =>
              renderGroup(foreground, { expanded, theme, width, shortcut, commandLabels }, warning),
            ),
          );
        } else if (warning) groups.addChild(new Text(warning, 0, 0));
      }
      return groups;
    }
    let group: Component | undefined;
    let drawnWith: typeof drawnEntries | undefined;
    return {
      render(width) {
        if (shownSession && drawnWith !== drawnEntries) {
          drawnWith = drawnEntries;
          group = draw(shownSession);
        }
        return group?.render(width) ?? [];
      },
      invalidate() {},
    };
  });

  function trackReply({ message }: MessageStartEvent | MessageUpdateEvent) {
    if (message.role !== "assistant") return;
    repliedCalls = message.content.flatMap((block) =>
      block.type === "toolCall" ? [{ args: block.arguments, isSubagent: block.name === SUBAGENT_TOOL.name }] : [],
    );
    labelCalls();
  }
  // A reply that does not stream has no updates.
  pi.on("message_start", trackReply);
  pi.on("message_update", trackReply);

  // Calls start in submission order. One made by another tool has no result in the conversation.
  pi.on("tool_execution_start", ({ toolName, toolCallId, parentToolCallId }, ctx) => {
    const isSubagent = toolName === SUBAGENT_TOOL.name;
    // SDK sessions can run tools without emitting session_start.
    if (isSubagent && !session) board.resumeNumbering(lastTaskNumber(ctx.sessionManager));
    if (parentToolCallId !== undefined) return;
    const place = { replyId: latestReplyId(ctx.sessionManager), position: startedCalls.length };
    const call = {
      place,
      toolName,
      toolCallId,
      isSubagent,
      tasks: [],
      isRecorded: false,
      hasResult: false,
      isFinalized: false,
    };
    startedCalls.push(call);
    // Pi preflights siblings in order. Once execution begins, crew trust prompts have their own callback.
    preflight = isSubagent || toolName === COMMAND_TOOL ? call : undefined;
    pendingInput = preflight;
    const original = repliedCalls[place.position]?.args;
    if (toolName === COMMAND_TOOL && original) commandCalls.set(original, call);
  });
  // Pi preflights direct calls in order but omits empty nested parent IDs here. Don't reuse a sibling's start.
  pi.on("tool_call", ({ toolName, toolCallId, input, parentToolCallId }) => {
    if (toolName === SUBAGENT_TOOL.name || toolName === COMMAND_TOOL) {
      const call = pendingInput;
      const direct = parentToolCallId === undefined && call?.toolName === toolName && call.toolCallId === toolCallId;
      if (direct) pendingInput = undefined;
      callsByInput.set(input, direct ? call : undefined);
    }
  });
  pi.on("ui_prompt_start", ({ kind }) => {
    if (preflight && (kind === "confirm" || kind === "select")) showApproval(preflight, "Awaiting approval");
  });
  pi.on("ui_prompt_end", () => {
    if (preflight?.phase === "Awaiting approval") showApproval(preflight, "Preparing");
  });
  // Pi ends a call that it does not run, which has no duration, before it starts the next. The results of all calls
  // follow only once the others have run.
  pi.on("tool_execution_end", ({ durationMs, parentToolCallId, toolCallId, toolName, isError }) => {
    if (parentToolCallId !== undefined) return;
    // Validation can skip tool_call, and the first matching end record may belong to a sibling with the same ID.
    if (durationMs === undefined && pendingInput?.toolName === toolName && pendingInput.toolCallId === toolCallId) {
      pendingInput = undefined;
    }
    const call = startedCalls.find(
      (call) => !call.ended && call.toolName === toolName && call.toolCallId === toolCallId,
    );
    if (call) {
      call.ended = true;
      if (preflight === call) preflight = undefined;
      if (isError && call.tasks.length === 0) {
        call.phase = durationMs === undefined || call.phase === "Denied" ? "Denied" : "Not started";
        labelCalls();
      }
      if (call.toolName === COMMAND_TOOL && call.tasks[0]) {
        const task = call.tasks[0];
        const startedAt = board.get(task.id)?.startedAt;
        if (startedAt !== undefined) task.startedAt = startedAt;
        else call.phase = "Not started";
      }
    }
    if (durationMs === undefined) settleNumbers(startedCalls.length - 1);
  });
  // A call that ran no task is recorded here, so that it does not look like one whose outcomes were lost. If its error
  // flag cannot be read, the record would have to guess it.
  pi.on("message_end", ({ message }) => {
    if (message.role === "assistant" && (message.stopReason === "error" || message.stopReason === "aborted")) {
      // Pi runs none of its calls.
      for (const { args } of repliedCalls) labelsByArgs.delete(args);
    }
    if (message.role !== "toolResult") return;
    const call = startedCalls.find(({ hasResult }) => !hasResult)!;
    call.hasResult = true;
    // Also a call that Pi had already prepared when the turn was aborted.
    if (call.tasks.length === 0) settleNumbers(call.place.position);
    if (!call.isSubagent || call.isRecorded || valueIn(message, "isError") === undefined) return;
    pi.appendEntry(OUTCOMES_ENTRY, describeOutcomes(call.place, describeCall("none", [], message)));
  });
  // Pi has saved the results by then, and other extensions can no longer change them.
  pi.on("turn_end", ({ entries, toolResults }, ctx) => {
    completions.remindAfter(
      startedCalls.flatMap(({ acknowledgement, place, toolName, toolCallId }) => {
        const result = toolResults[place.position];
        return acknowledgement &&
          result &&
          valueIn(result, "toolName") === toolName &&
          valueIn(result, "toolCallId") === toolCallId
          ? [{ ...acknowledgement, result }]
          : [];
      }),
    );
    const subagentCalls = startedCalls.filter(({ isSubagent }) => isSubagent);
    startedCalls = [];
    if (subagentCalls.length > 0) {
      const results = latestResults(ctx.sessionManager);
      // Also those already finalized, because a record that was saved since can contradict theirs.
      subagentCalls.forEach(({ tasks, isBackground }, index) => {
        if (!isBackground) board.finalize(tasks, results[index]);
      });
    }
    const ungrouped = ungroupedTurns(ctx.sessionManager);
    // A group on screen has lost its list of results, and would show its turn next to the new group.
    if (ungrouped.flat().some((id) => drawnEntries.has(id))) drawnEntries = new Set();
    const groups = ungrouped.map((data) => ({ type: "custom" as const, customType: GROUP_ENTRY, data }));
    return groups.length > 0 ? { entries: [...entries, ...groups] } : undefined;
  });

  // A turn has no group if Pi was killed before the end of it, or if /tree went back to the middle of it.
  function showSession({ mode, sessionManager }: ExtensionContext) {
    if (mode !== "tui") return;
    shownSession = sessionManager;
    commandLabels.clear();
    for (const { args, dispatch, started } of recordedCommands(sessionManager)) {
      if (!commandCalls.has(args)) dispatches.set(args, { ...dispatch, started });
      const command = dispatches.get(args)?.command;
      if (command) commandLabels.set(dispatch.numbers[0]!, command);
    }
    for (const { args, numbers } of recordedNumbers(sessionManager)) labelsByArgs.set(args, { numbers });
    ungroupedTurns(sessionManager).forEach((group) => pi.appendEntry(GROUP_ENTRY, group));
  }
  pi.on("session_start", async ({ reason }, ctx) => {
    board.resumeNumbering(lastTaskNumber(ctx.sessionManager));
    if (reason === "startup" && process.platform === "win32") void recoverCompilerScratch(ctx);
    showSession(ctx);
    if (commands.config) boardSettings = commands.config.board;
    if (ctx.mode === "tui") {
      const availableShortcut = () => {
        const shortcut = commands.config?.backgroundShortcut ?? DEFAULT_CONFIG.backgroundShortcut;
        return shortcut === "off" || sessionIdle(ctx) !== false || shortcutTaken(shortcut) ? "off" : shortcut;
      };
      ctx.ui.setWidget(LIVE_AREA, (tui, theme) => {
        regular = tui instanceof TuiMainScreen ? tui : undefined;
        const live = createLiveArea(
          tui,
          theme,
          () => {
            if (sessionController.signal.aborted || sessionIdle(ctx) === undefined) return [];
            const ids = startedCalls.flatMap(({ tasks }) => tasks.map(({ id }) => id));
            return board
              .list()
              .filter(
                (task) => (ids.includes(task.id) || backgroundIsLive(task)) && visibleTask(task, ctx.sessionManager),
              );
          },
          (views) => ({
            ...boardSettings,
            waiting: completions.waiting(ctx),
            backgroundShortcut: views.some(({ id }) => lifecycle.moveTargets(Number(id)).length)
              ? availableShortcut()
              : "off",
          }),
        );
        const unsubscribe = board.subscribe(() => tui.requestRender());
        return {
          ...live,
          dispose() {
            unsubscribe();
            live.dispose();
          },
        };
      });
      const command = taskcrewCommand();
      if (command) {
        const start = `/${command.name} `;
        const isSettingsPrefix = (lines: string[], line: number, col: number) => {
          const before = lines[line]?.slice(0, col).trimStart() ?? "";
          return before.startsWith(start) && suggestsSettings(before.slice(start.length));
        };
        ctx.ui.addAutocompleteProvider((current) => ({
          getSuggestions(lines, line, col, options) {
            // Pi treats Tab with no open argument menu as a forced file completion.
            return current.getSuggestions(
              lines,
              line,
              col,
              options.force && isSettingsPrefix(lines, line, col) ? { ...options, force: false } : options,
            );
          },
          applyCompletion: (...args) => current.applyCompletion(...args),
          shouldTriggerFileCompletion: (lines, line, col) =>
            isSettingsPrefix(lines, line, col) || (current.shouldTriggerFileCompletion?.(lines, line, col) ?? true),
        }));
      }
      detachShortcut = ctx.ui.onTerminalInput((data) => {
        // Pi filters releases for focused components only after terminal listeners run.
        if (isKeyRelease(data)) return;
        const shortcut = availableShortcut();
        if (shortcut === "off" || !matchesKey(data, shortcut)) return;
        moveForeground(ctx);
        return { consume: true };
      });
    }
    // Awaited, because a Pi that runs one prompt could exit before the removal.
    if (reason === "startup") await removeExpiredHistory(ctx);
  });
  pi.on("session_tree", (_event, ctx) => {
    for (let index = 0; index < pendingHistory.length;) {
      const { origin, type, data } = pendingHistory[index]!;
      if (onTaskOrigin(origin, ctx.sessionManager)) {
        pi.appendEntry(type, data);
        pendingHistory.splice(index, 1);
      } else index++;
    }
    showSession(ctx);
  });
  async function warnAboutBackgroundWork(_event: unknown, ctx: ExtensionContext) {
    const count = board.list().filter(backgroundIsLive).length;
    if (ctx.mode !== "tui" || !ctx.hasUI || !count) return;
    const leave = "Stop and leave";
    const answer = await ctx.ui.select(
      `Switching sessions will stop ${count} background ${count === 1 ? "task" : "tasks"}.`,
      ["Stay", leave],
    );
    if (answer !== leave) return { cancel: true };
  }
  pi.on("session_before_switch", warnAboutBackgroundWork);
  pi.on("session_before_fork", warnAboutBackgroundWork);

  async function showView(ui: ExtensionUIContext, createView: (host: ViewHost) => View): Promise<void> {
    const open = (overlay: boolean) =>
      ui.custom<"needs overlay" | void>(
        (tui, theme, keybindings, done) => {
          const regular = tui instanceof TuiMainScreen ? tui : undefined;
          if (regular && !overlay) {
            done("needs overlay");
            return new Container();
          }
          closeView = () => done();
          const view = createView({
            tui,
            theme,
            keybindings,
            height: () => (regular ? coverableRows(regular) : Math.max(1, tui.terminal.rows - RESERVED_ROWS)),
            close: closeView,
          });
          const component: Component & { dispose(): void } = {
            // Without this, the page keys scroll the fullscreen transcript instead.
            capturesViewportInput: true,
            // A dialog that takes the focus is drawn below the overlay, so the overlay makes way for it.
            render: (width) => (regular && regular.getFocusedComponent() !== component ? [] : view.render(width)),
            handleInput(data) {
              view.handleInput(data);
              tui.requestRender();
            },
            invalidate() {},
            dispose() {
              view.dispose?.();
              closeView = undefined;
            },
          };
          // Pi gives the editor slot focus as soon as the factory resolves.
          return view.ready?.then(() => component) ?? component;
        },
        { overlay, overlayOptions: VIEW_OVERLAY },
      );
    // A docked view would push the transcript above the regular screen, unlike an overlay, but only the factory learns
    // which mode Pi is in.
    if ((await open(false)) === "needs overlay") await open(true);
  }

  function settingsIn(ctx: ExtensionContext, host: ViewHost, onClose: () => void): View {
    const { hasUI, ui } = ctx;
    const { tui, theme, keybindings, height } = host;
    let confirmation: OverlayHandle | undefined;
    const panel = openSettings({
      ...commands.settingsSource(ctx),
      height: () => (confirmation ? tui.terminal.rows : height()),
      width: () => tui.terminal.columns,
      // Regular mode already uses an overlay. In fullscreen, widgets can clip the editor slot.
      onConsent(open) {
        if (tui.mode !== "fullscreen") return;
        if (open) confirmation = tui.showOverlay({ ...panel, invalidate() {} }, VIEW_OVERLAY);
        else {
          confirmation?.hide();
          confirmation = undefined;
        }
      },
      theme,
      keybindings,
      onSaved: applySettings,
      unavailableReason(config, checkingConsent) {
        if (!config.commands.enabled && !commands.trustProblem) return;
        return (
          commands.unavailableReason(ctx, config) ??
          (!checkingConsent && !pi.getActiveTools().includes(COMMAND_TOOL)
            ? "Pi has disabled the managed command tool."
            : undefined)
        );
      },
      shortcutConflict: ({ backgroundShortcut }) => shortcutTaken(backgroundShortcut, keybindings),
      onChange: () => tui.requestRender(),
      onClose,
      onLateRefusal: (reason) => warnUser({ hasUI, ui }, `TaskCrew: a settings change was not saved: ${reason}`),
    });
    return {
      ...panel,
      render: (width) => (confirmation ? [] : panel.render(width)),
      dispose: () => confirmation?.hide(),
    };
  }

  pi.registerCommand(TASKCREW_COMMAND, {
    description: TASKCREW_COMMAND_DESCRIPTION,
    getArgumentCompletions: (prefix) => (suggestsSettings(prefix) ? [SETTINGS_ARGUMENT] : null),
    async handler(args, ctx) {
      if (args.startsWith(COMPLETION_WAKE)) {
        // A wake deferred by Pi can outlive the runner that requested it.
        if (args !== wakeArgs || !completionWake) return;
        try {
          await completionWake(ctx);
        } finally {
          completionWake = undefined;
        }
        return;
      }
      if (ctx.mode !== "tui") return;
      if (args.trim() === "settings") return showView(ctx.ui, (host) => settingsIn(ctx, host, host.close));
      const { sessionManager } = ctx;
      const boardTasks = board.list();
      const abandoned = new Set(boardTasks.filter((view) => !visibleTask(view, sessionManager)).map(({ id }) => id));
      const restored = sessionTasks().filter(
        ({ id }) => abandoned.has(id) || !boardTasks.some((view) => view.id === id),
      );
      await showView(ctx.ui, (host) => {
        const { tui, theme, keybindings, height, close } = host;
        /** In place of the list that they were opened from. */
        let settings: View | undefined;
        const inspector = createInspector({
          now: Date.now,
          height,
          onClose: close,
          theme,
          keybindings,
          currentRun: () =>
            [
              ...new Set([
                ...currentIds(),
                ...board
                  .list()
                  .filter(backgroundIsLive)
                  .map(({ id }) => id),
              ]),
            ].filter((id) => !abandoned.has(id)),
          activeBatch: (id) => lifecycle.activeBatch(Number(id)),
          moveTargets: (id) => lifecycle.moveTargets(Number(id)),
          onMove: (id) => moveForeground(ctx, Number(id)),
          onCancel(id) {
            const task = board.get(id);
            if (task && visibleTask(task, sessionManager)) lifecycle.cancel(Number(id));
          },
          onSettings() {
            settings = settingsIn(ctx, host, () => (settings = undefined));
          },
          onChange: () => tui.requestRender(),
        });
        let verified = new Map<string, CompletionStatus>();
        let leaf: string | null | undefined;
        const inspectsCompletion = ({ id, kind, mode, status, startedAt }: TaskView) =>
          FINAL_STATUSES.includes(status) &&
          (kind === "shell"
            ? startedAt !== undefined && mode === "background" && commands.isDirect(Number(id))
            : directBackgroundCrew.has(id));
        const hasVerifiedCompletion = ({ id, kind, status }: TaskView, completions = verified) => {
          const recorded = completions.get(id);
          return recorded?.kind === kind && recorded?.status === status;
        };
        const inspectReply = (view: TaskView) => {
          if (!inspectsCompletion(view) || hasVerifiedCompletion(view)) return view;
          const { error: _error, ...status } = view;
          return view.kind === "shell"
            ? { ...status, commandOutput: "unverified" as const, output: "" }
            : { ...status, output: REPLY_WITHHELD };
        };
        function refreshCompletionReplies({ updateInspector = true } = {}) {
          const settled = board.list().filter(inspectsCompletion);
          if (settled.length === 0) return;
          const now = sessionManager.getLeafId();
          if (leaf === now) return;
          leaf = now;
          const previous = verified;
          verified = new Map(
            completionEntries(sessionManager.getBranch()).flatMap(({ verified, evidence }) =>
              verified ? (evidence?.record?.statuses ?? []).map((status) => [String(status.number), status]) : [],
            ),
          );
          if (!updateInspector) return;
          for (const view of settled) {
            if (
              hasVerifiedCompletion(view, previous) !== hasVerifiedCompletion(view) &&
              visibleTask(view, sessionManager)
            ) {
              inspector.update(inspectReply(view));
            }
          }
        }
        refreshCompletionReplies({ updateInspector: false });
        const shown = board
          .list()
          .filter(({ id }) => !abandoned.has(id))
          .map(inspectReply);
        const views = [...restored, ...shown].toSorted((a, b) => Number(a.id) - Number(b.id));
        views.forEach((view) => inspector.update(view));
        if (views.length !== 1) inspector.openList();
        const unsubscribe = board.subscribe((view, removed) => {
          if (visibleTask(view, sessionManager)) inspector.update(inspectReply(view));
          const saved = removed.length > 0 ? sessionTasks() : [];
          for (const id of removed.filter((id) => !abandoned.has(id))) {
            const task = saved.find((view) => view.id === id);
            if (!task) inspector.remove(id);
            // Until the outcome and the result are saved, the inspector already shows all that is known.
            else if (task.isRestored && task.status !== "unknown") inspector.restore(task);
          }
          tui.requestRender();
        });
        const stopRefresh = refreshElapsedTimes(tui);
        return {
          render(width) {
            finalizeSavedCalls(sessionManager);
            refreshCompletionReplies();
            return (settings ?? inspector).render(width);
          },
          handleInput: (data) => (settings ?? inspector).handleInput(data),
          dispose() {
            settings?.dispose?.();
            stopRefresh();
            unsubscribe();
          },
        };
      });
    },
  });

  pi.events.on("subagents:capabilities", (query) => {
    if (typeof query === "object" && query !== null && "respond" in query && typeof query.respond === "function") {
      query.respond({ agentExtensions: true });
    }
  });

  pi.events.on("background:will-resume", (query) => {
    if (!isRecord(query)) return;
    const { sessionId, respond } = query;
    if (typeof sessionId === "string" && typeof respond === "function" && completions.willResume(sessionId)) {
      respond({ willResume: true });
    }
  });

  // Pi can exit as soon as the handlers return, so child processes must be gone by then.
  pi.on("session_shutdown", async (_event, ctx) => {
    sessionController.abort();
    detachShortcut?.();
    completionWake = undefined;
    pendingHistory.length = 0;
    closeView?.();
    const closing = session;
    session = undefined;
    await Promise.all([lifecycle.shutdown(), injected !== lifecycle && injected?.shutdown()]);
    await Promise.allSettled(closing?.calls ?? []);
    await commands
      .dispose()
      .catch(() => warnUser(ctx, "TaskCrew: could not safely remove this session's temporary command logs."));
  });
}
