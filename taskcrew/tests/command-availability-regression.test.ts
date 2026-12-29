import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Agent } from "@earendil-works/pi-agent-core";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  getCurrentSystemPrompt,
  getCurrentTools,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
  AgentSession,
  convertToLlm,
  createAgentSessionRuntime,
  createAgentSessionServices,
  createCodingTools,
  InteractiveMode,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import { expect, it, onTestFinished, vi } from "vitest";
import subagentExtension from "../index.js";
import { LARGE, memoryTerminal, PARENT_REPLY } from "./support/display.js";
import { suiteTimeout } from "./support/ownership.js";
import { writeSettings } from "./support/settings.js";
import { managedCommands, shellHome, shellSession } from "./support/shell-session.js";
import { withPendingWork } from "./support/temp-dir.js";

const command = "taskcrew_command";
const output = "taskcrew_output";

it("hides and refuses managed tools with an SDK base Bash override but leaves Bash usable", suiteTimeout, async () => {
  const home = await shellHome();
  vi.stubEnv("PI_OFFLINE", "1");
  const faux = fauxProvider();
  const modelRuntime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false });
  modelRuntime.registerNativeProvider(faux.provider);
  const exec = vi.fn(async () => ({ exitCode: 0 }));
  const input = { command: "printf host > forbidden", timeout: 2 };
  const probe = "try_managed_command";
  const bash = createCodingTools(home.cwd, { bash: { operations: { exec } } }).find(({ name }) => name === "bash")!;
  const runtime = await createAgentSessionRuntime(
    async ({ sessionManager, ...options }) => {
      const services = await createAgentSessionServices({
        ...options,
        modelRuntime,
        settingsManager: SettingsManager.inMemory({ quietStartup: true }),
        resourceLoaderReloadOptions: { resolveProjectTrust: async () => true },
        resourceLoaderOptions: {
          noExtensions: true,
          extensionFactories: [
            subagentExtension,
            (pi) => {
              pi.registerTool({
                name: probe,
                label: "Try managed command",
                description: "Call the active managed command without using its declaration.",
                parameters: { type: "object" },
                async execute(_id, _input, signal, _update, ctx) {
                  const { result, isError } = await ctx.executeTool(command, input, signal ? { signal } : undefined);
                  return { ...result, isError };
                },
              });
            },
          ],
        },
      });
      const session = new AgentSession({
        ...services,
        sessionManager,
        agent: new Agent({
          initialState: { model: faux.getModel() },
          convertToLlm,
          streamFn: (model, context, options) => modelRuntime.streamSimple(model, context, options),
        }),
        baseToolsOverride: { bash },
      });
      return { session, services, extensionsResult: services.resourceLoader.getExtensions(), diagnostics: [] };
    },
    { ...home, sessionManager: SessionManager.inMemory(home.cwd) },
  );
  const { session } = runtime;
  const interactive = new InteractiveMode(runtime, { terminal: memoryTerminal(LARGE).terminal });
  onTestFinished(() => runtime.dispose().finally(() => interactive.stop()));
  await interactive.init();
  const active = session.getActiveToolNames();
  expect(active.sort()).toEqual(["bash", "subagent", probe]);
  session.setActiveToolsByName([...active, command, output]);
  expect(session.getCallableToolNames()).toContain(command);

  const requests: TranscriptContext[] = [];
  faux.setResponses([
    (request) => {
      requests.push(request);
      return fauxAssistantMessage([fauxToolCall("bash", input), fauxToolCall(probe, {})], { stopReason: "toolUse" });
    },
    fauxAssistantMessage(PARENT_REPLY),
  ]);
  await withPendingWork(async (track) => {
    await track(session.prompt("Check command availability."), () => session.abort());
  });
  const { messages } = requests[0]!;
  expect(
    getCurrentTools(messages)
      .map(({ name }) => name)
      .sort(),
  ).toEqual(active);
  expect(getCurrentSystemPrompt(messages)).not.toContain(command);
  expect(exec).toHaveBeenCalledExactlyOnceWith(input.command, home.cwd, expect.anything());
  const refused = session.messages.find((message) => message.role === "toolResult" && message.toolName === probe);
  expect(refused).toMatchObject({
    isError: true,
    content: [{ type: "text", text: expect.stringContaining("native Bash tool") }],
  });
  await expect(readFile(join(home.cwd, "forbidden"))).rejects.toMatchObject({ code: "ENOENT" });
});

it("hides still-active managed tools without Bash and independently refuses their calls", suiteTimeout, async () => {
  let restricted = false;
  const policy: ExtensionFactory = (pi) => {
    pi.on("before_agent_start", ({ systemPromptOptions }) => {
      if (restricted) systemPromptOptions.selectedTools = ["read", command, output];
    });
  };
  const pi = await shellSession(await shellHome(), { after: [policy] });
  const retained = "private-managed-output";
  expect(await pi.command(command, { command: `printf ${retained}` }, "authorized")).toMatchObject({ isError: false });

  restricted = true;
  await pi.prompt();
  const { messages } = pi.requests.at(-1)!;
  expect(getCurrentTools(messages).map(({ name }) => name)).toEqual(["read"]);
  expect(getCurrentSystemPrompt(messages)).not.toContain(command);
  expect(pi.session.getActiveToolNames()).toEqual(expect.arrayContaining([command, output]));

  await pi.prompt(
    fauxToolCall(command, { command: "printf denied" }, { id: "restricted-command" }),
    fauxToolCall(output, { task: 1 }, { id: "restricted-output" }),
  );
  expect((await pi.result("restricted-command")).isError).toBe(true);
  const refused = await pi.result("restricted-output");
  expect(refused.isError).toBe(true);
  expect(refused.text).not.toContain(retained);
  expect(pi.lifecycle.inspect(2)).toBeUndefined();
});

it("keeps a managed tool disabled on reload even if removed before its first request", suiteTimeout, async () => {
  const pi = await shellSession(await shellHome());
  const active = pi.session.getActiveToolNames();
  expect(active).toEqual(expect.arrayContaining([command, output]));
  const restricted = active.filter((name) => name !== output);
  pi.session.setActiveToolsByName(restricted);
  await pi.session.reload();

  await pi.prompt();
  expect(
    getCurrentTools(pi.requests.at(-1)!.messages)
      .map(({ name }) => name)
      .sort(),
  ).toEqual(restricted.sort());
});

it("restores a known suspension from a saved session without restoring an explicit removal", suiteTimeout, async () => {
  const home = await shellHome();
  const sessionManager = SessionManager.create(home.cwd, join(home.agentDir, "sessions"));
  const pi = await shellSession(home, { sessionManager });
  await pi.prompt();
  const active = pi.session.getActiveToolNames();
  expect(active).toEqual(expect.arrayContaining([command, output]));
  const withoutOutput = active.filter((name) => name !== output);
  pi.session.setActiveToolsByName(withoutOutput);
  await writeSettings(home.agentDir, { commands: { permission: "off" } });
  await pi.session.reload();
  await pi.prompt();
  expect(pi.session.getActiveToolNames()).not.toContain(command);
  await pi.close();

  await writeSettings(home.agentDir, managedCommands);
  const reopened = await shellSession(home, { sessionManager: SessionManager.open(sessionManager.getSessionFile()!) });
  await reopened.prompt();
  const tools = getCurrentTools(reopened.requests.at(-1)!.messages).map(({ name }) => name);
  expect(tools.sort()).toEqual(withoutOutput.sort());
});
