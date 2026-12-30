import { randomUUID } from "node:crypto";
import {
  getAgentDir,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
  type ExtensionToolContext,
  type ExtensionUIContext,
  type MessageStartEvent,
  type MessageUpdateEvent,
} from "@earendil-works/pi-coding-agent";
import { Container, Spacer, Text, TuiMainScreen, type Component } from "@earendil-works/pi-tui";
import { registerManagedCommand } from "./src/command.js";
import { createCompletionDelivery } from "./src/completion.js";
import { DEFAULT_CONFIG, loadConfig } from "./src/config.js";
import { cleanupHistory } from "./src/history-cleanup.js";
import { createInspector } from "./src/inspector.js";
import { createTaskLifecycle, type TaskLifecycle } from "./src/lifecycle.js";
import {
  createLiveArea,
  describeCall,
  outcomesOf,
  refreshElapsedTimes,
  renderCall,
  renderCallResult,
  renderCompletion,
  renderGroup,
  renderProgress,
  unchangedDetails,
  type CallLabel,
  type TaskView,
} from "./src/renderer.js";
import { createScheduler } from "./src/scheduler.js";
import { openSettings } from "./src/settings.js";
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
  describeOutcomes,
  describeStart,
  GROUP_ENTRY,
  HISTORY_ENTRY,
  isSavedRun,
  lastTaskNumber,
  latestReplyId,
  latestResults,
  NUMBERS_ENTRY,
  onTaskOrigin,
  OUTCOMES_ENTRY,
  recordedNumbers,
  savedResults,
  savedTasks,
  sharesIdWithOtherTool,
  shownTurns,
  taskOrigin,
  ungroupedTurns,
  type CallNumbers,
  type CallPlace,
  type CompletionStatus,
  type TaskOrigin,
} from "./src/transcript.js";
import type { SubagentConfig } from "./src/types.js";
import { FINAL_STATUSES, listIn, REPLY_WITHHELD, valueIn, withholdReply } from "./src/verification.js";
import { reclaimCompilerScratch } from "./src/windows-scratch.js";

type SubagentTool = ReturnType<typeof createSubagentTool>;

const LIVE_AREA = "subagents";
const TASKCREW_COMMAND = "taskcrew";
const TASKCREW_COMMAND_DESCRIPTION = "Inspect crew tasks (read-only) or configure TaskCrew with /taskcrew settings.";
const COMPLETION_WAKE = "--internal-completion-wake";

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
  isSubagent: boolean;
  tasks: TaskView[];
  /** Whether execution, rather than the transcript fallback, accounts for this call. */
  isRecorded: boolean;
  hasResult: boolean;
  isBackground?: boolean;
  /** Whether the inspector has the result that Pi saved. */
  isFinalized: boolean;
}

interface View extends Pick<Component, "render"> {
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

async function removeExpiredHistory(ctx: ExtensionContext): Promise<void> {
  const agentDir = getAgentDir();
  // The first tool call reports broken settings. Until they are fixed, how long to keep history is unknown.
  const config = await loadConfig({ agentDir }).catch(() => undefined);
  if (!config) return;
  const { retentionDays, problem } = config.history;
  await cleanupHistory({ agentDir, retentionDays, problem, onWarning: (message) => warnUser(ctx, message) });
}

export default function subagentExtension(
  pi: ExtensionAPI,
  { lifecycle: injected }: { lifecycle?: TaskLifecycle | Pick<TaskLifecycle, "shutdown"> } = {},
): void {
  const lifecycle = injected && "startBatch" in injected ? injected : createTaskLifecycle({ board: createTaskBoard() });
  const { board } = lifecycle;
  const sessionController = new AbortController();
  const wakeArgs = `${COMPLETION_WAKE}=${randomUUID()}`;
  let completionWake: ((ctx: ExtensionCommandContext) => Promise<void>) | undefined;
  const deliverCompletion = createCompletionDelivery(pi, sessionController.signal, (wake) => {
    if (completionWake) return;
    // Pi emits no event when a tree guard cancels navigation, and waitForIdle is only available to commands.
    const command = pi
      .getCommands()
      .find(
        ({ name, source, description }) =>
          source === "extension" &&
          description === TASKCREW_COMMAND_DESCRIPTION &&
          (name === TASKCREW_COMMAND || name.startsWith(`${TASKCREW_COMMAND}:`)),
      );
    if (!command) return;
    completionWake = wake;
    pi.sendUserMessage(`/${command.name} ${wakeArgs}`, { expandPromptTemplates: true });
  });
  const commands = registerManagedCommand(pi, sessionController.signal, lifecycle, deliverCompletion);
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
  /** Background tasks follow the branch where they started, even if they settle on another one. */
  const taskOrigins = new Map<string, TaskOrigin>();
  const directBackgroundCrew = new Set<string>();
  const pendingHistory: { origin: TaskOrigin; type: string; data: unknown }[] = [];
  /** All tool calls of the parent's latest reply, as Pi draws them. */
  let repliedCalls: RepliedCall[] = [];
  let hasLiveArea = false;
  /** The IDs of the saved entries in the groups drawn so far. A group draws itself again once this is another set. */
  let drawnEntries = new Set<string>();

  /** Created on first use, so broken settings are reported by the tool call rather than at startup. */
  function openSession() {
    const agentDir = getAgentDir();
    const tool = loadConfig({ agentDir }).then((config) => {
      boardSettings = config.board;
      return createSubagentTool({
        agentDir,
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
    // The session can still be reading what the file had before.
    const tool = await session?.tool.catch(() => undefined);
    tool?.configure(config);
    commands.configure(config);
    boardSettings = config.board;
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
      const shown = held < 0 ? tasks.length : held;
      labelsByArgs.set(args, { numbers: numbers ?? tasks.map(() => ++number), shown: isHeld ? 0 : shown });
      isHeld ||= held >= 0;
    }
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
      session ??= openSession();
      const { tool, calls } = session;
      const started = callsByInput.get(params);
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
          const numbers = taskIds.map(Number);
          if (isAnnounced) {
            pi.appendEntry<CallNumbers>(NUMBERS_ENTRY, { place: started?.place, numbers });
            origin = taskOrigin(ctx.sessionManager);
          }
          if (started) settleNumbers(started.place.position, numbers);
        }
        if (isFirst || !isBackground) {
          if (started) {
            started.tasks = tasks;
            currentRun = startedCalls;
          } else nested.tasks = tasks;
        }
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
          ready.execute(toolCallId, params, signal, reportProgress, ctx, isAnnounced && !started, (final) => {
            if (started) {
              started.isBackground = true;
              taskIds.forEach((id) => directBackgroundCrew.add(id));
            }
            const home = origin;
            if (!home) return;
            for (const id of taskIds) taskOrigins.set(id, home);
            const recording = final
              .then((result) => {
                if (started) {
                  deliverCompletion(ctx, home, {
                    kind: "agent",
                    result,
                    ...(historyIds.size > 0 && { historyPlace: started.place }),
                  });
                } else if (historyIds.size > 0) {
                  // Only the calling tool decides what it discloses from nested work.
                  recordHistory(ctx, home, OUTCOMES_ENTRY, describeOutcomes(undefined, outcomesOf(result.details)));
                }
              })
              .catch(() => warnUser(ctx, "TaskCrew: could not record background crew outcomes."))
              .finally(() => calls.delete(recording));
            calls.add(recording);
          }),
        )
        .then((result) => {
          if (started) started.isRecorded = true;
          if ("background" in result.details) return result;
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
    renderCall(args, theme, { expanded }) {
      let row: Component | undefined;
      let drawnWith: CallLabel | undefined;
      return {
        render(width) {
          const label = labelsByArgs.get(args);
          if (!row || drawnWith !== label) {
            drawnWith = label;
            const [first, ...rest] = renderCall(args as Record<string, unknown>, { expanded, ...label });
            // Without any text, the row takes no space.
            row = new Text(first ? [theme.fg("toolTitle", theme.bold(first)), ...rest].join("\n") : "", 0, 0);
          }
          return row.render(width);
        },
        invalidate() {},
      };
    },
    renderResult(result, { expanded, isPartial }, _theme, { args, executionStarted, isError }) {
      const { content } = result;
      const details = valueIn(result, "details");
      const verified = () => unchangedDetails({ content, details, isError });
      const lines = () =>
        isPartial
          ? renderProgress((details as ToolProgress["details"]).tasks, { now: Date.now() })
          : renderCallResult({ content, details: verified(), isError }, { expanded });
      // The live area and the groups show the calls that ran. Pi does not start any other, and fails it without details.
      const isShownElsewhere = () =>
        shownSession && (executionStarted || details !== undefined || isSavedRun(shownSession, args));
      return {
        render: (width) => (isShownElsewhere() ? [] : new Text(lines().join("\n"), 0, 0).render(width)),
        invalidate() {},
      };
    },
  });

  pi.registerMessageRenderer(COMPLETION_MESSAGE, renderCompletion);
  pi.registerEntryRenderer(GROUP_ENTRY, (entry, { expanded, keyHint }, theme) => {
    function draw(session: ExtensionContext["sessionManager"]): Component {
      const groups = new Container();
      for (const turn of shownTurns(session, entry)) {
        turn.entries.forEach(({ id }) => drawnEntries.add(id));
        const [heading = "", ...rest] = renderGroup(savedResults(turn), { expanded });
        const hint = expanded ? "" : ` (${keyHint("app.tools.expand", "to expand")})`;
        const warnings = sharesIdWithOtherTool(turn) ? [theme.fg("warning", SHARED_ID_WARNING)] : [];
        const lines = [theme.fg("toolTitle", theme.bold(heading)) + hint, ...warnings, ...rest];
        if (groups.children.length > 0) groups.addChild(new Spacer(1));
        groups.addChild(new Text(lines.join("\n"), 0, 0));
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
  pi.on("tool_execution_start", ({ toolName, parentToolCallId }, ctx) => {
    const isSubagent = toolName === SUBAGENT_TOOL.name;
    // SDK sessions can run tools without emitting session_start.
    if (isSubagent && !session) board.resumeNumbering(lastTaskNumber(ctx.sessionManager));
    if (parentToolCallId) return;
    const place = { replyId: latestReplyId(ctx.sessionManager), position: startedCalls.length };
    startedCalls.push({ place, isSubagent, tasks: [], isRecorded: false, hasResult: false, isFinalized: false });
    if (ctx.mode !== "tui" || !isSubagent || hasLiveArea) return;
    hasLiveArea = true;
    ctx.ui.setWidget(LIVE_AREA, (tui, theme) =>
      createLiveArea(
        tui,
        theme,
        () => startedCalls.flatMap(({ tasks }) => tasks),
        () => boardSettings,
      ),
    );
  });
  // Pi emits this for one call before it starts the next.
  pi.on("tool_call", ({ toolName, input, parentToolCallId }) => {
    if (toolName === SUBAGENT_TOOL.name) callsByInput.set(input, parentToolCallId ? undefined : startedCalls.at(-1));
  });
  // Pi ends a call that it does not run, which has no duration, before it starts the next. The results of all calls
  // follow only once the others have run.
  pi.on("tool_execution_end", ({ durationMs, parentToolCallId }) => {
    if (durationMs === undefined && !parentToolCallId) settleNumbers(startedCalls.length - 1);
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
  pi.on("turn_end", ({ entries }, ctx) => {
    const subagentCalls = startedCalls.filter(({ isSubagent }) => isSubagent);
    startedCalls = [];
    if (hasLiveArea) {
      hasLiveArea = false;
      ctx.ui.setWidget(LIVE_AREA, undefined);
    }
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
    for (const { args, numbers } of recordedNumbers(sessionManager)) labelsByArgs.set(args, { numbers });
    ungroupedTurns(sessionManager).forEach((group) => pi.appendEntry(GROUP_ENTRY, group));
  }
  pi.on("session_start", async ({ reason }, ctx) => {
    board.resumeNumbering(lastTaskNumber(ctx.sessionManager));
    if (reason === "startup" && process.platform === "win32") void recoverCompilerScratch(ctx);
    showSession(ctx);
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
  function warnAboutBackgroundWork(_event: unknown, ctx: ExtensionContext) {
    if (
      ctx.hasUI &&
      board.list().some(({ mode, status }) => mode === "background" && !FINAL_STATUSES.includes(status))
    ) {
      ctx.ui.notify("TaskCrew: switching sessions will stop running background tasks.", "warning");
    }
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
          return component;
        },
        { overlay, overlayOptions: { width: "100%", anchor: "bottom-left" } },
      );
    // A docked view would push the transcript above the regular screen, unlike an overlay, but only the factory learns
    // which mode Pi is in.
    if ((await open(false)) === "needs overlay") await open(true);
  }

  function settingsIn({ hasUI, ui }: ExtensionContext, host: ViewHost, onClose: () => void): View {
    const { tui, theme, keybindings, height } = host;
    return openSettings({
      agentDir: getAgentDir(),
      height,
      theme,
      keybindings,
      onSaved: applySettings,
      onChange: () => tui.requestRender(),
      onClose,
      onLateRefusal: (reason) => warnUser({ hasUI, ui }, `TaskCrew: a settings change was not saved: ${reason}`),
    });
  }

  pi.registerCommand(TASKCREW_COMMAND, {
    description: TASKCREW_COMMAND_DESCRIPTION,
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
      if (restored.length === 0 && boardTasks.length === abandoned.size) {
        ctx.ui.notify("No crew tasks to show in this session.", "info");
        return;
      }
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
            currentRun.flatMap(({ tasks }) => tasks.map(({ id }) => id)).filter((id) => !abandoned.has(id)),
          onSettings() {
            settings = settingsIn(ctx, host, () => (settings = undefined));
          },
          onChange: () => tui.requestRender(),
        });
        let verified = new Map<string, CompletionStatus>();
        let leaf: string | null | undefined;
        const inspectsCompletion = ({ id, kind, mode, status }: TaskView) =>
          FINAL_STATUSES.includes(status) &&
          (kind === "shell" ? mode === "background" && commands.isDirect(Number(id)) : directBackgroundCrew.has(id));
        const hasVerifiedCompletion = ({ id, kind, status }: TaskView, completions = verified) => {
          const recorded = completions.get(id);
          return recorded?.kind === kind && recorded?.status === status;
        };
        const inspectReply = (view: TaskView) => {
          if (!inspectsCompletion(view) || hasVerifiedCompletion(view)) return view;
          const { error: _error, commandOutput: _commandOutput, ...status } = view;
          const output =
            view.kind === "shell"
              ? "Command output is unavailable because its completion could not be verified."
              : REPLY_WITHHELD;
          return { ...status, output };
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
        if (views.length > 1) inspector.openList();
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

  // Pi can exit as soon as the handlers return, so child processes must be gone by then.
  pi.on("session_shutdown", async () => {
    sessionController.abort();
    completionWake = undefined;
    pendingHistory.length = 0;
    closeView?.();
    const closing = session;
    session = undefined;
    await Promise.all([lifecycle.shutdown(), injected !== lifecycle && injected?.shutdown()]);
    await Promise.allSettled(closing?.calls ?? []);
    await commands.dispose();
  });
}
