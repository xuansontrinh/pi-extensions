import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  getCurrentSystemPrompt,
  getCurrentTools,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
  createAgentSessionRuntime,
  InteractiveMode,
  SessionManager,
  SettingsManager,
  type AgentSessionEvent,
  type EventBus,
  type ExtensionAPI,
  type ExtensionContext,
  type ExtensionFactory,
  type ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import { expect, onTestFinished, vi, type MockInstance } from "vitest";
import subagentExtension from "../../index.js";
import { createTaskLifecycle } from "../../src/lifecycle.js";
import { createTaskBoard } from "../../src/tool.js";
import { delegationHome } from "./delegation.js";
import { ENTER } from "./activity.js";
import { createOfflineSession, LARGE, memoryTerminal, PARENT_REPLY } from "./display.js";
import { KEYS } from "./inspection.js";
import { patient } from "./readiness.js";
import { shellQuote } from "./shell-quote.js";
import { writeSettings } from "./settings.js";
import { within, type Track } from "./task-lifecycle.js";
import { withPendingWork } from "./temp-dir.js";

export const managedCommands = { commands: { enabled: true } };

export async function shellHome(settings: Record<string, unknown> = managedCommands) {
  const home = await delegationHome();
  await writeSettings(home.agentDir, settings);
  return home;
}

export function approvalDialog(confirm: ExtensionUIContext["confirm"]): ExtensionFactory {
  return (pi) => {
    pi.on("session_start", (_event, ctx) => {
      vi.spyOn(ctx.ui, "confirm").mockImplementation(confirm);
    });
  };
}

type CommandInput = Parameters<typeof fauxToolCall>[1];
type ToolEnd = Extract<AgentSessionEvent, { type: "tool_execution_end" }>;

export async function shellSession(
  home: { cwd: string; agentDir: string },
  {
    before = [],
    after = [],
    eventBus,
    mode = "tui",
    sessionManager = SessionManager.inMemory(home.cwd),
    projectTrusted = true,
    shellSettings,
    tools,
    excludeTools,
  }: {
    before?: ExtensionFactory[];
    after?: ExtensionFactory[];
    eventBus?: EventBus;
    mode?: ExtensionContext["mode"];
    sessionManager?: SessionManager;
    projectTrusted?: boolean;
    shellSettings?: { shellPath?: string; shellCommandPrefix?: string };
    tools?: string[];
    excludeTools?: string[];
  } = {},
) {
  vi.stubEnv("PI_OFFLINE", "1");
  const model = fauxProvider();
  const lifecycle = createTaskLifecycle({ board: createTaskBoard() });
  const selectors: MockInstance<ExtensionAPI["setActiveTools"]>[] = [];
  onTestFinished(() => selectors.forEach((spy) => spy.mockRestore()));
  const taskcrew: ExtensionFactory = (api) => {
    selectors.push(vi.spyOn(api, "setActiveTools"));
    return subagentExtension(api, { lifecycle });
  };
  const runtime = await createAgentSessionRuntime(
    (options) =>
      createOfflineSession(model, {
        ...options,
        settingsManager: SettingsManager.inMemory({ quietStartup: true, ...shellSettings }),
        resourceLoaderReloadOptions: { resolveProjectTrust: async () => projectTrusted },
        ...(eventBus && { eventBus }),
        ...(tools ? { tools } : {}),
        ...(excludeTools ? { excludeTools } : {}),
        extensions: [...before, taskcrew, ...after],
      }),
    { ...home, sessionManager },
  );
  const { session } = runtime;
  const screen = memoryTerminal(LARGE);
  const interactive = mode === "tui" ? new InteractiveMode(runtime, { terminal: screen.terminal }) : undefined;
  let closing: Promise<void> | undefined;
  const close = () => (closing ??= runtime.dispose().finally(() => interactive?.stop()));
  onTestFinished(close);
  if (interactive) await interactive.init();
  else await session.bindExtensions({ mode });
  const results: ToolEnd[] = [];
  const unsubscribe = session.subscribe((event) => {
    if (event.type === "tool_execution_end" && !event.parentToolCallId) results.push(event);
  });
  onTestFinished(unsubscribe);

  const requests: TranscriptContext[] = [];
  function prompt(...calls: ReturnType<typeof fauxToolCall>[]) {
    model.setResponses([
      ...(calls.length ? [fauxAssistantMessage(calls, { stopReason: "toolUse" })] : []),
      (request) => {
        requests.push(request);
        return fauxAssistantMessage(PARENT_REPLY);
      },
    ]);
    return runtime.session.prompt(calls.length ? "Make these tool calls." : "Continue the conversation.");
  }

  async function result(id: string) {
    return vi.waitFor(() => {
      const end = results.find(({ toolCallId }) => toolCallId === id);
      expect(end, `tool result for ${id}`).toBeDefined();
      const blocks: { text?: string }[] = end!.result.content;
      return {
        isError: end!.isError,
        text: blocks.map(({ text }) => text ?? "").join(""),
        details: end!.result.details,
      };
    }, patient);
  }

  async function command(tool: string, input: CommandInput, id: string) {
    await withPendingWork(async (track) => {
      await track(prompt(fauxToolCall(tool, input, { id })), () => session.abort());
    });
    return result(id);
  }

  function startCommand(
    track: Track,
    tool: string,
    input: CommandInput,
    id: string,
    release: () => void | Promise<void>,
  ) {
    expect(session.getActiveToolNames(), `${tool} in an authorized interactive session`).toContain(tool);
    return track(prompt(fauxToolCall(tool, input, { id })), async () => {
      await release();
      await session.abort();
    });
  }

  async function startHeldCommand(track: Track, id: string, beforeWait: string, afterWait: string) {
    const { command, release } = heldCommand(home.cwd, id, beforeWait, afterWait);
    const turn = startCommand(track, "taskcrew_command", { command, background: true }, id, release);
    const task = expectReceipt(await result(id));
    await within(turn, `the parent reply after starting ${id}`);
    return { task, release };
  }

  return {
    ...screen,
    get selectionWrites() {
      return selectors.flatMap((spy) => spy.mock.calls.map(([names]) => names));
    },
    close,
    runtime,
    session,
    model,
    lifecycle,
    prompt,
    requests,
    result,
    results,
    command,
    startCommand,
    startHeldCommand,
  };
}

type ShellPi = Awaited<ReturnType<typeof shellSession>>;

export const backgroundCommandPaths = ["explicit background", "Alt+Down", "configured delay"] as const;

export async function backgroundCommandSession(
  path: (typeof backgroundCommandPaths)[number],
  options?: Parameters<typeof shellSession>[1],
) {
  const home = await shellHome({
    commands: { enabled: true, autoBackgroundSeconds: path === "configured delay" ? 1 : "off" },
  });
  const pi = await shellSession(home, options);

  async function launch(track: Track, expectedTask?: number) {
    const work = heldCommand(home.cwd, "managed", "fs.writeFileSync('managed.started', '');");
    const started = join(home.cwd, "managed.started");
    const call = fauxToolCall(
      "taskcrew_command",
      {
        command: work.command,
        ...(path === "configured delay" ? {} : { background: path === "explicit background" }),
      },
      { id: "command" },
    );
    const turn = track(pi.prompt(call), async () => {
      await work.release();
      await pi.close();
    });
    if (path === "Alt+Down") {
      await vi.waitFor(() => (pi.results.length ? undefined : stat(started)), patient);
      expect(pi.results, "a foreground command should still be waiting for Alt+Down").toEqual([]);
      pi.press(KEYS.altDown);
    }
    const result = await pi.result(call.id);
    expectReceipt(result, expectedTask);
    await vi.waitFor(() => stat(started), patient);
    await within(turn, "the parent reply after the managed command acknowledgement");
    return { id: call.id, result };
  }

  return { pi, launch };
}

export const managedTools = ["taskcrew_command", "taskcrew_output"];
export const commandGuidance = /taskcrew_command[^\n]*foreground|foreground[^\n]*taskcrew_command/i;

export async function modelRequest(pi: ShellPi) {
  const next = pi.requests.length;
  await pi.prompt();
  const { messages } = pi.requests[next]!;
  return {
    tools: getCurrentTools(messages)
      .map(({ name }) => name)
      .sort(),
    system: getCurrentSystemPrompt(messages),
  };
}

export function expectManagedHidden(request: Awaited<ReturnType<typeof modelRequest>>) {
  for (const name of managedTools) {
    expect(request.tools).not.toContain(name);
    expect(request.system).not.toContain(name);
  }
}

export async function expectSelectedTools(pi: ShellPi) {
  const selected = pi.runtime.session.getActiveToolNames().sort();
  const request = await modelRequest(pi);
  expect(request.tools).toEqual(selected);
  if (selected.includes("taskcrew_command")) expect(request.system).toMatch(commandGuidance);
  else expect(request.system).not.toContain("taskcrew_command");
  expect(pi.selectionWrites).toEqual([]);
}

export const nestedCalls: ExtensionFactory = (api) => {
  for (const kind of ["command", "output"]) {
    api.registerTool({
      name: `nested_${kind}`,
      label: `Nested ${kind}`,
      description: `Try the managed ${kind} through Pi.`,
      parameters: { type: "object" },
      async execute(_id, input, signal, _update, ctx) {
        const { result, isError } = await ctx.executeTool(`taskcrew_${kind}`, input, signal ? { signal } : undefined);
        return { ...result, isError, details: { nested: kind, result: result.details } };
      },
    });
  }
};

export async function expectManagedRefusals(pi: ShellPi, cwd: string, task: number, retained?: string) {
  for (const kind of ["command", "output"]) {
    const input = kind === "command" ? { command: "printf denied > forbidden" } : { task };
    for (const via of ["taskcrew", "nested"]) {
      const tool = `${via}_${kind}`;
      const result = await pi.command(tool, input, `refused-${tool}`);
      if (via === "nested") expect(result.details).toMatchObject({ nested: kind });
      expect(result.isError, `${tool}: ${result.text}`).toBe(true);
      if (retained) expect(JSON.stringify(result)).not.toContain(retained);
    }
  }
  await expect(readFile(join(cwd, "forbidden"))).rejects.toMatchObject({ code: "ENOENT" });
}

type SettingsTerminal = Pick<ReturnType<typeof memoryTerminal>, "press" | "screen">;

const marker = /^ *[›❯] +/;
const choice = /^(?:Off|On|Alt\+(?:↓|Down)|Ctrl\+Alt\+B|Custom(?:…|\.\.\.)?|\d+ (?:seconds?|minutes?))(?: |$)/;
const rowText = (row: string) => row.replace(marker, "").trim();
const selected = (rows: string[], picking = false) =>
  rows.findIndex((row) => marker.test(row) && choice.test(rowText(row)) === picking);

export async function selectSetting(pi: SettingsTerminal, label: string, picking = false) {
  const rows = () => pi.screen().split("\n");
  const target = new RegExp(`^${label}(?: |$)`);
  for (let step = 0; step < 13; step++) {
    const screen = rows();
    const from = selected(screen, picking);
    const to = screen.findIndex((row) => target.test(rowText(row)));
    expect(from, "a selected row").toBeGreaterThanOrEqual(0);
    expect(to, `a row for ${label}`).toBeGreaterThanOrEqual(0);
    if (from === to) return;
    pi.press(from > to ? KEYS.up : KEYS.down);
    await vi.waitFor(() => {
      const current = rows();
      const index = selected(current, picking);
      expect(index).toBeGreaterThanOrEqual(0);
      expect(rowText(current[index]!)).not.toBe(rowText(screen[from]!));
    }, patient);
  }
  const screen = rows();
  expect(rowText(screen[selected(screen, picking)] ?? "")).toMatch(target);
}

export async function chooseSetting(pi: SettingsTerminal, name: string, value: string) {
  await selectSetting(pi, name);
  pi.press(ENTER);
  await vi.waitFor(() => expect(selected(pi.screen().split("\n"), true)).toBeGreaterThanOrEqual(0), patient);
  await selectSetting(pi, value, true);
  pi.press(ENTER);
  await vi.waitFor(() => expect(selected(pi.screen().split("\n"), true)).toBe(-1), patient);
}

export async function confirmManagedCommands(pi: SettingsTerminal, choice: "Enable" | "Cancel" | "Escape") {
  await vi.waitFor(() => expect(pi.screen()).toMatch(/Enable managed commands\?/), patient);
  expect(pi.screen()).toMatch(/^ *[›❯] +Cancel\b/m);
  if (choice === "Enable") {
    pi.press(KEYS.down);
    await vi.waitFor(() => expect(pi.screen()).toMatch(/^ *[›❯] +Enable\b/m), patient);
  }
  pi.press(choice === "Escape" ? KEYS.escape : ENTER);
  await vi.waitFor(() => expect(pi.screen()).not.toContain("Enable managed commands?"), patient);
}

export async function setManagedCommands(pi: ShellPi, value: "Off" | "On") {
  await withPendingWork(async (track) => {
    let closed = false;
    const panel = track(pi.session.prompt("/taskcrew settings"), () => (closed ? undefined : pi.close()));
    const heading = /TASKCREW +Settings\b/;
    await vi.waitFor(() => expect(pi.screen()).toMatch(heading), patient);
    await chooseSetting(pi, "Managed commands", value);
    if (value === "On") await confirmManagedCommands(pi, "Enable");
    await vi.waitFor(() => expect(pi.screen()).toMatch(new RegExp(`Managed commands +${value}\\b`)), patient);
    pi.press(KEYS.escape);
    await within(panel, "closing TaskCrew settings");
    closed = true;
    await vi.waitFor(() => expect(pi.screen()).not.toMatch(heading), patient);
  });
}

export const shellCommand = (...args: string[]) => [process.execPath, ...args].map(shellQuote).join(" ");

export function heldCommand(dir: string, name: string, beforeWait: string, afterWait = "", holdMs = 12_000) {
  const releaseFile = join(dir, `${name}.release`);
  const command = shellCommand(
    "-e",
    `const fs = require('node:fs');
    ${beforeWait}
    const deadline = Date.now() + ${holdMs};
    const poll = setInterval(() => {
      if (fs.existsSync(process.argv[1])) {
        clearInterval(poll);
        ${afterWait}
      } else if (Date.now() >= deadline) {
        clearInterval(poll);
        process.exitCode = 2;
      }
    }, 20);`,
    releaseFile,
  );
  return { command, release: () => writeFile(releaseFile, "") };
}

export function expectReceipt(result: { isError: boolean; text: string }, number?: number): number {
  expect(result.isError, result.text).toBe(false);
  const receipt = JSON.parse(result.text);
  expect(receipt).toMatchObject({
    background: true,
    tasks: [{ number: number ?? expect.any(Number), status: "running" }],
  });
  return receipt.tasks[0].number;
}
