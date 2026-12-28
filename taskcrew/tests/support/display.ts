import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type Message } from "@earendil-works/pi-ai";
import {
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  InteractiveMode,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ExtensionAPI,
  type ExtensionContext,
  type ExtensionFactory,
  type TuiMode,
} from "@earendil-works/pi-coding-agent";
import { Text, type Terminal } from "@earendil-works/pi-tui";
import { expect, onTestFinished, vi } from "vitest";
import taskcrew from "../../index.js";
import type { RunResult } from "../../src/runner.js";
import { completed, holdRuns, waitForStartedTasks, type Home } from "./delegation.js";
import { KEYS, scoutHome } from "./inspection.js";
import { patient } from "./readiness.js";

export const LARGE = { columns: 100, rows: 30 };
/** Can cut previews short, so results are read there while expanded. */
export const SMALL = { columns: 40, rows: 10 };
export const EXPAND = "\x0f";
export const PARENT_REPLY = "The parent has replied.";

type Size = typeof LARGE;
/** Calls are numbered unless they have an `id`, and go to the read tool instead of a subagent if they have a `path`. */
type Call = Parameters<typeof fauxToolCall>[1] & { id?: string };

const TOKEN = /\x1b\[([0-9;?]*)[ -/]*([@-~])|\x1b[\]_P^][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[^[]|[\r\n]|[^\x1b\r\n]+/g;

function memoryTerminal(initial: Size) {
  const size = { ...initial };
  const blank = (count: number) => Array<string>(count).fill("");
  let rows = blank(size.rows);
  let scrollback: string[] = [];
  let x = 0;
  let y = 0;
  let written = "";
  let scrollbackClears = 0;
  let onInput = (_data: string) => {};
  let onResize = () => {};

  const control: Record<string, (count: number, params: number[]) => void> = {
    A: (count) => (y = Math.max(0, y - count)),
    B: (count) => (y = Math.min(size.rows - 1, y + count)),
    G: (count) => (x = count - 1),
    H: (count, params) => {
      y = Math.min(size.rows, count) - 1;
      x = (params[1] || 1) - 1;
    },
    J: (_count, [mode]) => {
      if (mode === 2) rows = blank(size.rows);
      if (mode !== 3) return;
      scrollback = [];
      scrollbackClears++;
    },
    K: (_count, [mode]) => (rows[y] = mode === 2 ? "" : rows[y]!.slice(0, x)),
  };

  function print(text: string) {
    const row = rows[y]!;
    rows[y] = row.slice(0, x).padEnd(x) + text + row.slice(x + text.length);
    x += text.length;
  }

  function lineFeed() {
    if (y < size.rows - 1) return void y++;
    scrollback.push(rows.shift()!);
    rows.push("");
  }

  const terminal: Terminal = {
    start(input, resized) {
      onInput = input;
      onResize = resized;
    },
    write(data) {
      written += data;
      for (const [token, params, final] of data.matchAll(TOKEN)) {
        if (final) {
          const values = params!.split(";").map(Number);
          control[final]?.(values[0] || 1, values);
        } else if (token === "\r") x = 0;
        else if (token === "\n") lineFeed();
        else if (!token.startsWith("\x1b")) print(token);
      }
    },
    get columns() {
      return size.columns;
    },
    get rows() {
      return size.rows;
    },
    kittyProtocolActive: false,
    stop() {},
    async drainInput() {},
    moveBy() {},
    hideCursor() {},
    showCursor() {},
    clearLine() {},
    clearFromCursor() {},
    clearScreen() {},
    setTitle() {},
    setProgress() {},
    setProgramStatus() {},
  };

  return {
    terminal,
    screen: () => rows.map((row) => row.trimEnd()).join("\n"),
    history: () => [...scrollback, ...rows].map((row) => row.trimEnd()).join("\n"),
    written: () => written,
    scrollbackClears: () => scrollbackClears,
    press: (keys: string) => onInput(keys),
    resize(next: Size) {
      Object.assign(size, next);
      while (rows.length > size.rows) scrollback.push(rows.shift()!);
      rows.push(...blank(size.rows - rows.length));
      y = Math.min(y, size.rows - 1);
      onResize();
    },
  };
}

interface PiOptions {
  size?: Size;
  tuiMode?: TuiMode;
  sessionManager?: SessionManager;
  extensions?: ExtensionFactory[];
}

interface OfflineOptions {
  cwd: string;
  agentDir: string;
  sessionManager: SessionManager;
  /** Pi loads no others. */
  extensions: ExtensionFactory[];
  settingsManager?: SettingsManager;
}

/** Creates a session of Pi whose only model is the scripted one, so that it needs no network. */
export async function createOfflineSession(
  { provider, getModel }: Pick<ReturnType<typeof fauxProvider>, "provider" | "getModel">,
  { extensions, ...options }: OfflineOptions,
) {
  const modelRuntime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false });
  modelRuntime.registerNativeProvider(provider);
  const services = await createAgentSessionServices({
    ...options,
    modelRuntime,
    resourceLoaderOptions: { noExtensions: true, extensionFactories: extensions },
  });
  const created = await createAgentSessionFromServices({ ...options, services, model: getModel() });
  return { ...created, services, diagnostics: services.diagnostics };
}

/** Counts across openings because a resumed session still shows the marks saved before. */
let marks = 0;

export async function openPi(
  { cwd, agentDir }: Home,
  { size = LARGE, tuiMode = "regular", sessionManager = SessionManager.inMemory(cwd), extensions = [] }: PiOptions = {},
) {
  vi.stubEnv("PI_OFFLINE", "1");
  const runs = holdRuns();
  const parent = fauxProvider();
  const settingsManager = SettingsManager.inMemory({ quietStartup: true });
  let host!: { pi: ExtensionAPI; ctx: ExtensionContext };

  function bystander(pi: ExtensionAPI) {
    pi.registerEntryRenderer("note", (entry) => new Text(String(entry.data), 0, 0));
    pi.on("session_start", (_event, ctx) => {
      host = { pi, ctx };
    });
  }

  const runtime = await createAgentSessionRuntime(
    (options) =>
      createOfflineSession(parent, {
        ...options,
        settingsManager,
        extensions: [taskcrew, ...extensions, bystander],
      }),
    { cwd, agentDir, sessionManager },
  );
  const screen = memoryTerminal(size);
  const mode = new InteractiveMode(runtime, { terminal: screen.terminal, tuiMode });
  let open = true;
  async function close() {
    if (!open) return;
    open = false;
    await runtime.dispose();
    mode.stop();
  }
  onTestFinished(close);
  await mode.init();

  const runOf = (task: string) => {
    const run = runs.find(({ options }) => options.task === task);
    if (!run) throw new Error(`No run has started for the task ${JSON.stringify(task)}.`);
    return run;
  };
  const settle = () => sleep(60);
  const contexts: Message[][] = [];
  const reply = (context: { messages: readonly { role: string }[] }) => {
    contexts.push(context.messages.filter(({ role }) => role !== "system") as Message[]);
    return fauxAssistantMessage(PARENT_REPLY);
  };
  let turn: Promise<void> = Promise.resolve();

  async function note(...texts: string[]) {
    texts.forEach((text) => host.pi.appendEntry("note", text));
    await settle();
  }

  return {
    ...screen,
    runs,
    runtime,
    contexts,
    close,
    settle,
    theme: (name: string) => host.ctx.ui.setTheme(name),
    /** Pi animates its spinner, and clears the scrollback for it at times that no test can predict. */
    hideSpinner: () => host.ctx.ui.setWorkingVisible(false),
    command: (text: string) => void runtime.session.prompt(text),

    async delegate(calls: Call[], started = calls.length, ...laterTurns: Call[][]) {
      const turns = [calls, ...laterTurns].map((turnCalls) => {
        const toolCalls = turnCalls.map(({ id, ...input }, index) =>
          fauxToolCall("path" in input ? "read" : "subagent", input, { id: id ?? `call-${index + 1}` }),
        );
        return fauxAssistantMessage(toolCalls, { stopReason: "toolUse" });
      });
      parent.setResponses([...turns, reply]);
      turn = runtime.session.prompt("Delegate the work.");
      await waitForStartedTasks(runs, started);
      await settle();
    },

    async ask(text: string, ready?: Promise<void>) {
      parent.setResponses([
        async (context) => {
          await ready;
          return reply(context);
        },
      ]);
      await runtime.session.prompt(text);
      await settle();
    },

    async parentReplied() {
      await turn;
      await settle();
    },

    async report(task: string, tool?: string, output = "") {
      runOf(task).options.onProgress?.({
        usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, cost: 0.0421, turns: 1 },
        output,
        tools: tool ? [{ name: tool, state: "running" }] : [],
      });
      await settle();
    },

    async finish(task: string, result: RunResult = completed(answerTo(task))) {
      runOf(task).finish(result);
      await settle();
    },

    note,

    async toggleExpansion() {
      screen.press(EXPAND);
      await settle();
    },

    /** A changed notice setting makes Pi replace every row of the conversation. */
    async replaceRows() {
      for (const keys of ["/settings", "\r", "notices", "\r", "\r", KEYS.escape, KEYS.escape]) {
        screen.press(keys);
        await settle();
      }
    },

    async panes() {
      const mark = `[end of conversation ${++marks}]`;
      await note(mark);
      const [conversation = "", live = ""] = screen.history().split(mark);
      return { conversation, live };
    },
  };
}

export type Pi = Awaited<ReturnType<typeof openPi>>;

/** The marker of the selected setting, its label and its value. */
export const SETTINGS_ROW =
  /^([❯ ]) +(Board mode|Visible tasks|Show first|Max \w+(?: size)?|Save child sessions|Retention \(days\)) +(\S.*)$/;

export const rowsIn = (pi: Pick<Pi, "screen">) =>
  pi
    .screen()
    .split("\n")
    .flatMap((line) => {
      const [, marker, label, value] = SETTINGS_ROW.exec(line) ?? [];
      if (!label || !value) return [];
      const columns = [line.indexOf(label), line.length - value.length];
      return [{ label, value, columns, isSelected: marker === "❯" }];
    });

export const selectedIn = (pi: Pick<Pi, "screen">) =>
  rowsIn(pi).flatMap(({ label, isSelected }) => (isSelected ? [label] : []));

export const waitForSettingsSelection = (pi: Pick<Pi, "screen">) =>
  vi.waitFor(() => expect(selectedIn(pi), "the selected setting").toHaveLength(1), patient);

export const waitForSettingsFeedback = (
  pi: Pick<Pi, "screen">,
  ...feedback: [string | RegExp, ...(string | RegExp)[]]
) =>
  vi.waitFor(() => {
    const screen = pi.screen();
    for (const required of feedback) expect(screen).toMatch(required);
  }, patient);

export async function openPiRunning(calls: Call[], { started, ...options }: PiOptions & { started?: number } = {}) {
  const pi = await openPi(await scoutHome(), options);
  await pi.delegate(calls, started);
  return pi;
}

export async function openSavedPi(options: PiOptions = {}) {
  const home = await scoutHome();
  const sessionManager = SessionManager.create(home.cwd, join(home.agentDir, "sessions"));
  const pi = await openPi(home, { ...options, sessionManager });
  const file = sessionManager.getSessionFile()!;
  return {
    pi,
    sessionManager,
    file,
    async resume() {
      await pi.close();
      return openPi(home, { ...options, sessionManager: SessionManager.open(file) });
    },
  };
}

export function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { open, opened };
}

export type ResultHook = "tool_result" | "message_end";

export const changeDetails =
  (hook: ResultHook, change: (details: any) => any): ExtensionFactory =>
  (pi) => {
    if (hook === "tool_result") pi.on(hook, ({ details }) => ({ details: change(details) }));
    else {
      pi.on(hook, ({ message }) =>
        message.role === "toolResult" ? { message: { ...message, details: change(message.details) } } : undefined,
      );
    }
  };

export const rewriteResults =
  (hook: ResultHook, change: (text: string) => string, ready?: Promise<void>): ExtensionFactory =>
  (pi) => {
    const rewrite = async (content: readonly { type: string; text?: string }[]) => {
      await ready;
      return [{ type: "text" as const, text: change(content.map(({ text = "" }) => text).join("")) }];
    };
    if (hook === "tool_result") pi.on(hook, async ({ content }) => ({ content: await rewrite(content) }));
    else {
      pi.on(hook, async ({ message }) =>
        message.role === "toolResult"
          ? { message: { ...message, content: await rewrite(message.content) } }
          : undefined,
      );
    }
  };

/** An extension that blocks each single call for the task. */
export const blockTask =
  (task: string): ExtensionFactory =>
  (pi) => {
    pi.on("tool_call", ({ input }) =>
      "task" in input && input.task === task ? { block: true, reason: "Blocked by policy" } : undefined,
    );
  };

export const answerTo = (task: string) => `Answer to ${task}`;

export const scout = (task: string) => ({ agent: "scout", task });

export const SHARED_ID = "shared-id";
export const sharingId = <T extends object>(call: T) => ({ ...call, id: SHARED_ID });

export const tasks = ["Review auth", "Review billing", "Review cache", "Review docs"];
export const overlappingCalls = tasks.slice(0, 3).map(scout);

export const sequence = (text: string, parts: string[]): string[] =>
  text.replace(/[\s│├└─]+/g, " ").match(new RegExp(parts.join("|"), "g")) ?? [];

/** The first row of a task has its number or its instructions, unlike a reply, which can only mention these. */
const TASK_LABEL = /^(?=.*(?:#\d|— Review ))/m;

export const taskRows = (text: string) => text.split(TASK_LABEL).filter((rows) => TASK_LABEL.test(rows));

/** The instructions count only in a label without a number, because several tasks can have the same. */
const labelOf = (task: string, number = tasks.indexOf(task) + 1) =>
  new RegExp(`^(?:.*#${number}\\b|(?!.*#\\d).*— ${task})`);

export const rowsOf = (task: string, text: string, number?: number) =>
  taskRows(text).find((rows) => labelOf(task, number).test(rows)) ?? "";

export function expectRows(text: string, expected: RegExp[], shownTasks = tasks) {
  const rows = taskRows(text);
  expect(rows).toHaveLength(expected.length);
  expected.forEach((pattern, index) => {
    expect(rows[index]).toMatch(labelOf(shownTasks[index]!, index + 1));
    expect(rows[index]).toMatch(pattern);
  });
}

/**
 * The wording of a heading is free. It has neither the instructions nor the number of a task. The label of a call that
 * never ran, "subagent scout", has neither of them too, so a heading also needs a count or an outcome.
 */
const GROUP_HEADING =
  /^(?!.*(?:Review |#\d))(?:(?=.*(?<![\\/])\bTaskCrew\b)(?=.*(?:[\d✓✗⊘]|completed|failed|cancelled|finished))|(?=.*\b\d+ (?:\w+ )?(?:agents?|tasks?|results?)\b)|(?=.*\b(?:agents|tasks|results)\b[^\w\n]*\d))/im;

export const shownGroups = async (pi: Pi) =>
  (await pi.panes()).conversation
    .split(GROUP_HEADING)
    .slice(1)
    .map((group) => group.split(PARENT_REPLY)[0]!.trimEnd());

export const shownIn = async (pi: Pi, results: string[]) => sequence((await pi.panes()).conversation, results);

export async function onlyGroup(pi: Pi) {
  const groups = await shownGroups(pi);
  expect(groups).toHaveLength(1);
  return groups[0]!;
}

export async function expectOneGroup(pi: Pi, results: string[], known = results) {
  const group = await onlyGroup(pi);
  expect(sequence(group, known)).toEqual(results);
  expect(await shownIn(pi, known)).toEqual(results);
  return group;
}

/** A heading can state the total or only a count per outcome, and needs no number for a single subagent. */
export function countsIn(group: string) {
  const counts = [...group.split("\n")[0]!.matchAll(/(?<![\w.$])\d+(?![\w.])/g)].map(Number);
  return counts.length ? [...counts, counts.reduce((sum, count) => sum + count)] : [1];
}
