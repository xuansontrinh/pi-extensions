import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type TranscriptContext } from "@earendil-works/pi-ai";
import {
  createAgentSessionRuntime,
  InteractiveMode,
  SessionManager,
  SettingsManager,
  type AgentSessionEvent,
  type ExtensionContext,
  type ExtensionFactory,
  type ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import { expect, onTestFinished, vi } from "vitest";
import subagentExtension from "../../index.js";
import { createTaskLifecycle } from "../../src/lifecycle.js";
import { createTaskBoard } from "../../src/tool.js";
import { delegationHome } from "./delegation.js";
import { createOfflineSession, LARGE, memoryTerminal, PARENT_REPLY } from "./display.js";
import { patient } from "./readiness.js";
import { shellQuote } from "./shell-quote.js";
import { writeSettings } from "./settings.js";
import { withPendingWork } from "./temp-dir.js";

export const managedCommands = { commands: { permission: "allow" } };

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
type Track = Parameters<Parameters<typeof withPendingWork>[0]>[0];
type ToolEnd = Extract<AgentSessionEvent, { type: "tool_execution_end" }>;

export async function shellSession(
  home: { cwd: string; agentDir: string },
  {
    before = [],
    after = [],
    mode = "tui",
    sessionManager = SessionManager.inMemory(home.cwd),
    projectTrusted = true,
    tools,
  }: {
    before?: ExtensionFactory[];
    after?: ExtensionFactory[];
    mode?: ExtensionContext["mode"];
    sessionManager?: SessionManager;
    projectTrusted?: boolean;
    tools?: string[];
  } = {},
) {
  vi.stubEnv("PI_OFFLINE", "1");
  const model = fauxProvider();
  const lifecycle = createTaskLifecycle({ board: createTaskBoard() });
  const runtime = await createAgentSessionRuntime(
    (options) =>
      createOfflineSession(model, {
        ...options,
        settingsManager: SettingsManager.inMemory({ quietStartup: true }),
        resourceLoaderReloadOptions: { resolveProjectTrust: async () => projectTrusted },
        ...(tools ? { tools } : {}),
        extensions: [...before, (pi) => subagentExtension(pi, { lifecycle }), ...after],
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
    return session.prompt(calls.length ? "Make these tool calls." : "Continue the conversation.");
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

  return { ...screen, close, session, lifecycle, prompt, requests, result, results, command, startCommand };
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
