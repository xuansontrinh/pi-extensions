import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Container, Spacer, Text, TuiMainScreen, type Component } from "@earendil-works/pi-tui";
import { loadConfig } from "./src/config.js";
import { createInspector } from "./src/inspector.js";
import {
  createLiveArea,
  describeCall,
  outcomesOf,
  refreshElapsedTimes,
  renderCall,
  renderCallResult,
  renderGroup,
  renderProgress,
  unchangedDetails,
  type TaskView,
} from "./src/renderer.js";
import { createScheduler } from "./src/scheduler.js";
import { createSubagentTool, SUBAGENT_TOOL, type ToolContext, type ToolProgress, type ToolUpdate } from "./src/tool.js";
import {
  describeOutcomes,
  GROUP_ENTRY,
  isSavedRun,
  latestReplyId,
  latestResults,
  OUTCOMES_ENTRY,
  savedResults,
  sharesIdWithOtherTool,
  shownTurns,
  ungroupedTurns,
  type CallPlace,
} from "./src/transcript.js";
import { valueIn } from "./src/verification.js";
import { reclaimCompilerScratch } from "./src/windows-scratch.js";

type SubagentTool = ReturnType<typeof createSubagentTool>;

const LIVE_AREA = "subagents";

const SHARED_ID_WARNING =
  "Warning: another tool's call has the same ID, so Pi's own rows above may show wrong, missing or duplicate results.";

interface StartedCall {
  place: CallPlace;
  isSubagent: boolean;
  tasks: TaskView[];
  /** Whether its tasks have ended, so that their outcomes were recorded. */
  isRecorded: boolean;
  hasResult: boolean;
  /** Whether the inspector has the result that Pi saved. */
  isFinalized: boolean;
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
  const message = `Subagents: ${unverified} leftover compiler folder(s) could not be verified or removed.`;
  if (hasUI) ui.notify(message, "warning");
  else console.error(message);
}

export default function subagentExtension(pi: ExtensionAPI): void {
  let session: { tool: Promise<SubagentTool>; controller: AbortController; calls: Set<Promise<unknown>> } | undefined;
  let closeInspector: (() => void) | undefined;
  /**
   * The saved session, while the terminal interface shows it. Pi draws a session that it switches to before it emits
   * session_start, so what depends on this is decided when a component renders.
   */
  let shownSession: ExtensionContext["sessionManager"] | undefined;
  /** The calls of the current parent turn, in submission order. Those to other tools count too, but have no tasks. */
  let startedCalls: StartedCall[] = [];
  /** By arguments, because Pi passes the same object to the tool_call event of a call and to its execution. */
  const callsByInput = new WeakMap<object, StartedCall>();
  let hasLiveArea = false;
  /** The IDs of the saved entries in the groups drawn so far. A group draws itself again once this is another set. */
  let drawnEntries = new Set<string>();

  /** Created on first use, so a broken subagents.json is reported by the tool call rather than at startup. */
  function openSession() {
    const controller = new AbortController();
    const agentDir = getAgentDir();
    const tool = loadConfig({ agentDir }).then((config) =>
      createSubagentTool({
        agentDir,
        config,
        scheduler: createScheduler({ maxConcurrency: config.maxConcurrency }),
        signal: controller.signal,
      }),
    );
    tool.catch(() => {
      if (session?.tool === tool) session = undefined;
    });
    return { tool, controller, calls: new Set<Promise<unknown>>() };
  }

  const currentBoard = () => session?.tool.then(({ board }) => board).catch(() => undefined);

  /**
   * Pi has no event for a saved result, and other extensions can change it until then. But Pi saves it before the redraw
   * that it requests for the result, so the inspector calls this whenever it is drawn.
   */
  function finalizeSavedCalls(board: SubagentTool["board"], session: ExtensionContext["sessionManager"]) {
    if (!startedCalls.some(({ isSubagent, hasResult, isFinalized }) => isSubagent && hasResult && !isFinalized)) return;
    const subagentCalls = startedCalls.filter(({ isSubagent }) => isSubagent);
    for (const [index, result] of latestResults(session).entries()) {
      const call = subagentCalls[index]!;
      if (call.isFinalized) continue;
      call.isFinalized = true;
      board.finalize(call.tasks, result);
    }
  }

  pi.registerTool<typeof SUBAGENT_TOOL.parameters, unknown>({
    ...SUBAGENT_TOOL,
    async execute(
      toolCallId: string,
      params: object,
      signal: AbortSignal | undefined,
      onUpdate: ToolUpdate | undefined,
      ctx: ToolContext,
    ) {
      session ??= openSession();
      const { tool, calls } = session;
      const started = callsByInput.get(params);
      // Other extensions can change what they get in place, so they get copies.
      const reportProgress: ToolUpdate = (update) => {
        if (started) started.tasks = update.details.tasks;
        onUpdate?.(structuredClone(update));
      };
      const call = tool
        .then((ready) => ready.execute(toolCallId, params, signal, reportProgress, ctx))
        .then((result) => {
          if (started) {
            started.isRecorded = true;
            pi.appendEntry(OUTCOMES_ENTRY, describeOutcomes(started.place, outcomesOf(result.details)));
          }
          return structuredClone({ ...result, details: { ...result.details, place: started?.place } });
        });
      calls.add(call);
      try {
        return await call;
      } finally {
        calls.delete(call);
      }
    },
    // Pi's own frame changes color when a call finishes, which would redraw a label that has scrolled off.
    renderShell: "self",
    renderCall(args, theme, { expanded }) {
      const [label = "", ...rest] = renderCall(args as Record<string, unknown>, { expanded });
      return new Text([theme.fg("toolTitle", theme.bold(label)), ...rest].join("\n"), 0, 0);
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

  // Calls start in submission order. One made by another tool has no result in the conversation.
  pi.on("tool_execution_start", ({ toolName, parentToolCallId }, ctx) => {
    if (parentToolCallId) return;
    const place = { replyId: latestReplyId(ctx.sessionManager), position: startedCalls.length };
    const isSubagent = toolName === SUBAGENT_TOOL.name;
    startedCalls.push({ place, isSubagent, tasks: [], isRecorded: false, hasResult: false, isFinalized: false });
    if (ctx.mode !== "tui" || !isSubagent || hasLiveArea) return;
    hasLiveArea = true;
    ctx.ui.setWidget(LIVE_AREA, (tui, theme) =>
      createLiveArea(tui, theme, () => startedCalls.flatMap(({ tasks }) => tasks)),
    );
  });
  // Pi emits this for one call before it starts the next.
  pi.on("tool_call", ({ toolName, input, parentToolCallId }) => {
    const started = startedCalls.at(-1);
    if (started && toolName === SUBAGENT_TOOL.name && !parentToolCallId) callsByInput.set(input, started);
  });
  // A call that ran no task is recorded here, so that it does not look like one whose outcomes were lost. If its error
  // flag cannot be read, the record would have to guess it.
  pi.on("message_end", ({ message }) => {
    if (message.role !== "toolResult") return;
    const call = startedCalls.find(({ hasResult }) => !hasResult)!;
    call.hasResult = true;
    if (!call.isSubagent || call.isRecorded || valueIn(message, "isError") === undefined) return;
    pi.appendEntry(OUTCOMES_ENTRY, describeOutcomes(call.place, describeCall("none", [], message)));
  });
  // Pi has saved the results by then, and other extensions can no longer change them.
  pi.on("turn_end", async ({ entries }, ctx) => {
    const subagentCalls = startedCalls.filter(({ isSubagent }) => isSubagent);
    startedCalls = [];
    if (hasLiveArea) {
      hasLiveArea = false;
      ctx.ui.setWidget(LIVE_AREA, undefined);
    }
    if (subagentCalls.length > 0) {
      const board = await currentBoard();
      const results = latestResults(ctx.sessionManager);
      // Also those already finalized, because a record that was saved since can contradict theirs.
      subagentCalls.forEach(({ tasks }, index) => board?.finalize(tasks, results[index]));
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
    ungroupedTurns(sessionManager).forEach((group) => pi.appendEntry(GROUP_ENTRY, group));
  }
  pi.on("session_start", ({ reason }, ctx) => {
    if (reason === "startup" && process.platform === "win32") void recoverCompilerScratch(ctx);
    showSession(ctx);
  });
  pi.on("session_tree", (_event, ctx) => showSession(ctx));

  pi.registerCommand("subagents", {
    description: "Inspect the tasks of the subagent tool, read-only. Escape returns.",
    async handler(_args, ctx) {
      if (ctx.mode !== "tui") return;
      const board = await currentBoard();
      if (!board || board.list().length === 0) {
        ctx.ui.notify("No subagent tasks have run in this session.", "info");
        return;
      }
      const { sessionManager } = ctx;
      const open = (overlay: boolean) =>
        ctx.ui.custom<"needs overlay" | void>(
          (tui, _theme, _keybindings, done) => {
            const regular = tui instanceof TuiMainScreen ? tui : undefined;
            if (regular && !overlay) {
              done("needs overlay");
              return new Container();
            }
            const inspector = createInspector({
              now: Date.now,
              height: () => (regular ? coverableRows(regular) : Math.max(1, tui.terminal.rows - RESERVED_ROWS)),
              onClose: () => done(),
            });
            board.list().forEach((view) => inspector.update(view));
            const unsubscribe = board.subscribe((view, removed) => {
              inspector.update(view);
              removed.forEach((id) => inspector.remove(id));
              tui.requestRender();
            });
            const stopRefresh = refreshElapsedTimes(tui);
            closeInspector = () => done();
            const component: Component & { dispose(): void } = {
              // Without this, the page keys scroll the fullscreen transcript instead.
              capturesViewportInput: true,
              // A dialog that takes the focus is drawn below the overlay, so the overlay makes way for it.
              render(width) {
                if (regular && regular.getFocusedComponent() !== component) return [];
                finalizeSavedCalls(board, sessionManager);
                return inspector.render(width);
              },
              handleInput(data) {
                inspector.handleInput(data);
                tui.requestRender();
              },
              invalidate() {},
              dispose() {
                stopRefresh();
                unsubscribe();
                closeInspector = undefined;
              },
            };
            return component;
          },
          { overlay, overlayOptions: { width: "100%", anchor: "bottom-left" } },
        );
      // A docked view would push the transcript above the regular screen, unlike an overlay, but only the factory learns
      // which mode Pi is in.
      if ((await open(false)) === "needs overlay") await open(true);
    },
  });

  pi.events.on("subagents:capabilities", (query) => {
    if (typeof query === "object" && query !== null && "respond" in query && typeof query.respond === "function") {
      query.respond({ agentExtensions: true });
    }
  });

  // Pi can exit as soon as the handlers return, so child processes must be gone by then.
  pi.on("session_shutdown", async () => {
    const closing = session;
    session = undefined;
    closeInspector?.();
    closing?.controller.abort();
    await Promise.allSettled(closing?.calls ?? []);
  });
}
