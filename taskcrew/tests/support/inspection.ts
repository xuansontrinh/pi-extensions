import { existsSync, readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { KeybindingsManager, TUI_KEYBINDINGS, stripTerminalSequences, type Component } from "@earendil-works/pi-tui";
import {
  discoverAndLoadExtensions,
  type ExtensionUIContext,
  type RegisteredCommand,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import { expect, onTestFinished, vi } from "vitest";
import type { TaskView } from "../../src/renderer.js";
import type { SubagentConfig } from "../../src/types.js";
import { delegationHome, globalAgentsDir, toolContext, writeAgent, type Home, type ToolResult } from "./delegation.js";
import { patient } from "./readiness.js";
import { makeTempDir } from "./temp-dir.js";

export { patient } from "./readiness.js";
export const NOW = 1_000_000;
export const SECRET_THOUGHT = "PRIVATE-THOUGHT";

export const KEYS = {
  up: "\x1b[A",
  down: "\x1b[B",
  altDown: "\x1b[1;3B",
  right: "\x1b[C",
  left: "\x1b[D",
  pageUp: "\x1b[5~",
  pageDown: "\x1b[6~",
  escape: "\x1b",
};

export const taskView = (overrides: Partial<TaskView> = {}): TaskView => ({
  id: "task-1",
  agent: "scout",
  task: "Review the diff",
  status: "running",
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 },
  tools: [],
  output: "",
  ...overrides,
});

export const plain = (lines: readonly string[]) => stripTerminalSequences(lines.join("\n"));

export const reviewTasks = {
  tasks: [
    { agent: "scout", task: "Review auth" },
    { agent: "scout", task: "Review billing" },
  ],
};

export const finalReviewReplies = [
  { agent: "scout", status: "completed", output: "Final notes for Review auth" },
  { agent: "scout", status: "completed", output: "Final notes for Review billing" },
];

export async function scoutHome(config?: Partial<SubagentConfig>) {
  const home = await delegationHome(config);
  await writeAgent(globalAgentsDir(home), "scout", ["model: acme/fast", "thinkingLevel: high"]);
  return home;
}

const lenient = <T extends object>(base: T): T =>
  new Proxy(base, {
    get: (target, key) =>
      key in target ? Reflect.get(target, key) : typeof key === "string" && key !== "then" ? vi.fn() : undefined,
  });

export const interactiveContext = (cwd: string) =>
  toolContext(cwd, { hasUI: true, ui: lenient({ confirm: async () => false }) });

const extensionRoot = join(import.meta.dirname, "..", "..");
const liveChild = join(import.meta.dirname, "..", "fixtures", "live-pi.mjs");

/** The extension launches the current script as the child Pi, so it is pointed at a scripted child. */
export async function liveChildren(options: { reply?: string; released?: boolean } = {}) {
  const directory = await makeTempDir();
  if (options.reply !== undefined) await writeFile(join(directory, "reply.txt"), options.reply);
  const release = () => writeFile(join(directory, "release"), "");
  if (options.released) await release();

  vi.stubEnv("LIVE_PI_DIR", directory);
  const originalScript = process.argv[1];
  process.argv[1] = liveChild;
  onTestFinished(async () => {
    process.argv[1] = originalScript as string;
    await release();
  });

  return {
    release,
    launches: () => {
      const log = join(directory, "launches.log");
      return existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : [];
    },
  };
}

export async function scoutSession(options?: Parameters<typeof liveChildren>[0]) {
  const home = await scoutHome({ subagentExecution: "foreground" });
  const children = await liveChildren(options);
  const pi = await loadFromPi(home);
  return { home, children, pi };
}

export async function runningReviews(onUpdate?: (update: ToolResult) => void) {
  const session = await scoutSession();
  const cancel = new AbortController();
  const call = session.pi.execute(reviewTasks, interactiveContext(session.home.cwd), cancel.signal, onUpdate);
  const ended = call.catch(() => undefined);
  onTestFinished(async () => {
    await session.children.release();
    await ended;
  });
  await vi.waitFor(() => expect(session.children.launches()).toHaveLength(2), patient);
  return { ...session, cancel, call };
}

/** A theme that leaves the text as it is. */
export const plainTheme = new Proxy({}, { get: () => (first: string, text?: string) => text ?? first }) as Theme;

const renderContext = (cwd: string, isPartial: boolean, expanded: boolean) => ({
  args: {},
  toolCallId: "call",
  invalidate: () => undefined,
  lastComponent: undefined,
  state: {},
  cwd,
  executionStarted: true,
  argsComplete: true,
  isPartial,
  expanded,
  showImages: false,
  isError: false,
});

export async function loadFromPi({ cwd, agentDir }: Home) {
  const { extensions, errors, runtime } = await discoverAndLoadExtensions([extensionRoot], cwd, agentDir);
  expect(errors).toEqual([]);
  // Tests that dispatch session hooks directly have no agent loadout to reconcile.
  runtime.getActiveTools = () => [];
  const extension = extensions[0];
  if (!extension) throw new Error("Pi loaded no extension from index.ts.");
  const definition = extension.tools.get("subagent")?.definition;
  if (!definition) throw new Error("The extension did not register a tool named subagent.");

  return {
    extension,
    execute: (params: unknown, ctx: unknown, signal?: AbortSignal, onUpdate?: (update: ToolResult) => void) =>
      definition.execute("call", params as never, signal, onUpdate as never, ctx as never) as Promise<ToolResult>,
    renderResult(result: ToolResult, { isPartial = false, expanded = false } = {}, width = 120) {
      if (!definition.renderResult) throw new Error("The subagent tool defines no renderResult.");
      const component = definition.renderResult(
        result as never,
        { isPartial, expanded },
        plainTheme,
        renderContext(cwd, isPartial, expanded) as never,
      );
      return plain(component.render(width));
    },
    async emit(type: string, event: object) {
      for (const handler of extension.handlers.get(type) ?? []) await handler({ type, ...event }, {} as never);
    },
    openInspector: (home: Home, hasUI = true) => openInspector(extension.commands.get("taskcrew"), home, hasUI),
  };
}

type CustomFactory = Parameters<ExtensionUIContext["custom"]>[0];
type View = Component & { dispose?(): void };

/** Runs /taskcrew as Pi does: `ui.custom` builds the view, gives it input, and ends when the view calls `done`. */
async function openInspector(command: RegisteredCommand | undefined, home: Home, hasUI: boolean) {
  if (!command) throw new Error("The extension did not register a command named taskcrew.");
  let view: View | undefined;
  let closed = false;
  const requestRender = vi.fn();
  const custom = vi.fn(
    (factory: CustomFactory) =>
      new Promise<unknown>((resolve) => {
        const tui = lenient({ requestRender, terminal: lenient({ columns: 100, rows: 30 }) });
        // Pi's app-level keybinding manager is not exported as a value; the TUI base class is what the view can rely on.
        const keybindings = new KeybindingsManager(TUI_KEYBINDINGS);
        const built = Promise.resolve(factory(tui as never, plainTheme, keybindings as never, done));
        void built.then((component) => {
          view = component;
        });
        function done(value: unknown) {
          closed = true;
          void built.then((component) => component.dispose?.());
          resolve(value);
        }
      }),
  );
  const ctx = lenient({
    cwd: home.cwd,
    mode: hasUI ? "tui" : "print",
    hasUI,
    isProjectTrusted: () => true,
    ui: lenient({ custom, notify: vi.fn() }),
  });
  const handled = command.handler("", ctx as never);
  return {
    custom,
    handled,
    requestRender,
    closed: () => closed,
    view: () => vi.waitFor(() => expect(view).toBeDefined(), patient),
    screen: () => plain(view?.render(100) ?? []),
    press: (...keys: string[]) => keys.forEach((key) => view?.handleInput?.(key)),
  };
}
