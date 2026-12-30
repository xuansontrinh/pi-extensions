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
import {
  expectManagedHidden,
  expectManagedRefusals,
  expectSelectedTools,
  managedCommands,
  managedTools,
  modelRequest,
  nestedCalls,
  setManagedCommands,
  shellHome,
  shellSession,
} from "./support/shell-session.js";
import { withPendingWork } from "./support/temp-dir.js";

const command = "taskcrew_command";
const output = "taskcrew_output";
const off = { commands: { enabled: false } };
const readAndBash = ["read", "bash"];

it("hides and refuses managed tools with an SDK base Bash override but leaves Bash usable", suiteTimeout, async () => {
  const home = await shellHome();
  vi.stubEnv("PI_OFFLINE", "1");
  const faux = fauxProvider();
  const modelRuntime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false });
  modelRuntime.registerNativeProvider(faux.provider);
  const exec = vi.fn(async () => ({ exitCode: 0 }));
  const input = { command: "printf host > forbidden", timeout: 2 };
  const bash = createCodingTools(home.cwd, { bash: { operations: { exec } } }).find(({ name }) => name === "bash")!;
  const runtime = await createAgentSessionRuntime(
    async ({ sessionManager, ...options }) => {
      const services = await createAgentSessionServices({
        ...options,
        modelRuntime,
        settingsManager: SettingsManager.inMemory({ quietStartup: true }),
        resourceLoaderReloadOptions: { resolveProjectTrust: async () => true },
        resourceLoaderOptions: { noExtensions: true, extensionFactories: [subagentExtension, nestedCalls] },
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
  const visible = ["bash", "nested_command", "nested_output", "subagent"];
  session.setActiveToolsByName([...visible, ...managedTools]);
  expect(session.getCallableToolNames()).toEqual(expect.arrayContaining(managedTools));

  const requests: TranscriptContext[] = [];
  faux.setResponses([
    (request) => {
      requests.push(request);
      return fauxAssistantMessage([fauxToolCall("bash", input), fauxToolCall("nested_command", input)], {
        stopReason: "toolUse",
      });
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
  ).toEqual(visible);
  expect(getCurrentSystemPrompt(messages)).not.toContain(command);
  expect(exec).toHaveBeenCalledExactlyOnceWith(input.command, home.cwd, expect.anything());
  const refused = session.messages.find(
    (message) => message.role === "toolResult" && message.toolName === "nested_command",
  );
  expect(refused).toMatchObject({
    isError: true,
    content: [{ type: "text", text: expect.stringContaining("native Bash tool") }],
  });
  await expect(readFile(join(home.cwd, "forbidden"))).rejects.toMatchObject({ code: "ENOENT" });
});

it.each(["before", "after"] as const)(
  "does not expand a read-and-Bash session selection made %s TaskCrew on explicit Enable",
  suiteTimeout,
  async (order) => {
    const policy: ExtensionFactory = (api) => {
      api.on("session_start", () => api.setActiveTools([...readAndBash]));
    };
    const pi = await shellSession(await shellHome(off), { [order]: [policy] });
    expect(pi.session.getActiveToolNames()).toEqual(readAndBash);
    expectManagedHidden(await modelRequest(pi));
    await setManagedCommands(pi, "On");
    const request = await modelRequest(pi);
    expect(request.tools).toEqual([...readAndBash].sort());
    expectManagedHidden(request);
    expect((await pi.command(command, { command: "printf denied" }, "denied")).isError).toBe(true);
    expect(pi.lifecycle.inspect(1)).toBeUndefined();
    await pi.session.reload();
    expectManagedHidden(await modelRequest(pi));
    expect(pi.selectionWrites).toEqual([]);
  },
);

it.each([{ excludeTools: [command] }, { excludeTools: [output] }, { excludeTools: managedTools }])(
  "honors host exclusions $excludeTools with native Bash available, including after Enable",
  suiteTimeout,
  async ({ excludeTools }) => {
    const home = await shellHome(off);
    const pi = await shellSession(home, { excludeTools });
    const selected = pi.session.getActiveToolNames();
    expect(selected).toContain("bash");
    for (const name of excludeTools) expect(selected).not.toContain(name);
    expectManagedHidden(await modelRequest(pi));
    await setManagedCommands(pi, "On");
    const request = await modelRequest(pi);
    const eligible = managedTools.filter((name) => !excludeTools.includes(name));
    expect(request.tools.filter((name) => managedTools.includes(name))).toEqual(eligible);
    expect(request.system.includes(command)).toBe(eligible.includes(command));
    expect.soft(pi.session.getActiveToolNames()).toEqual(selected);
    const retained = "host-restricted-output";
    if (eligible.includes(command)) {
      expect((await pi.command(command, { command: `printf ${retained}` }, "authorized")).isError).toBe(false);
    }
    for (const name of excludeTools) {
      const input = name === command ? { command: "printf denied > forbidden" } : { task: 1 };
      const result = await pi.command(name, input, name);
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).not.toContain(retained);
    }
    if (excludeTools.includes(command)) expect(pi.lifecycle.inspect(1)).toBeUndefined();
    await expect(readFile(join(home.cwd, "forbidden"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(pi.selectionWrites).toEqual([]);
  },
);

it.each(["before", "after"] as const)(
  "hides and refuses active managed tools when Bash is omitted %s TaskCrew",
  suiteTimeout,
  async (order) => {
    let restricted = false;
    const selected = ["read", ...managedTools, "nested_command", "nested_output"];
    const turn = [...selected];
    let observed: string[] | undefined;
    const policy: ExtensionFactory = (pi) => {
      pi.on("before_agent_start", ({ systemPromptOptions }) => {
        if (restricted) systemPromptOptions.selectedTools = turn;
      });
    };
    const observe: ExtensionFactory = (pi) => {
      pi.on("before_agent_start", ({ systemPromptOptions }) => {
        observed = systemPromptOptions.selectedTools;
      });
    };
    const home = await shellHome();
    const pi = await shellSession(home, {
      before: order === "before" ? [policy] : [],
      after: [...(order === "after" ? [policy] : []), observe, nestedCalls],
    });
    const retained = "private-managed-output";
    expect(await pi.command(command, { command: `printf ${retained}` }, "authorized")).toMatchObject({
      isError: false,
    });
    expect(await pi.command("nested_output", { task: 1 }, "authorized-read")).toMatchObject({
      isError: false,
      text: expect.stringContaining(retained),
    });

    restricted = true;
    const request = await modelRequest(pi);
    expect(observed).toBe(turn);
    expect(request.tools).toEqual(["nested_command", "nested_output", "read"]);
    expectManagedHidden(request);
    expect(pi.session.getActiveToolNames()).toEqual(selected);
    await expectManagedRefusals(pi, home.cwd, 1, retained);
    expect(pi.lifecycle.inspect(2)).toBeUndefined();
  },
);

it.each([false, true])(
  "resumes Pi's selection after Enable just before closing without another request (previously declared: %s)",
  suiteTimeout,
  async (previouslyDeclared) => {
    const home = await shellHome(previouslyDeclared ? managedCommands : off);
    const sessionManager = SessionManager.create(home.cwd, join(home.agentDir, "sessions"));
    const pi = await shellSession(home, { sessionManager });
    if (previouslyDeclared) {
      expect((await modelRequest(pi)).tools).toEqual(expect.arrayContaining(managedTools));
      await writeSettings(home.agentDir, off);
      await pi.session.reload();
    }
    expectManagedHidden(await modelRequest(pi));
    const selected = pi.session.getActiveToolNames();
    await setManagedCommands(pi, "On");
    expect.soft(pi.session.getActiveToolNames()).toEqual(selected);
    await pi.close();

    const reopened = await shellSession(home, {
      sessionManager: SessionManager.open(sessionManager.getSessionFile()!),
    });
    await expectSelectedTools(reopened);
  },
);

it("leaves a removal before the first request to Pi on reload", suiteTimeout, async () => {
  const pi = await shellSession(await shellHome());
  const active = pi.session.getActiveToolNames();
  expect(active).toEqual(expect.arrayContaining(managedTools));
  pi.session.setActiveToolsByName(active.filter((name) => name !== output));
  await pi.session.reload();
  await expectSelectedTools(pi);
});

it.each(["startup", "resume", "tree", "Enable"])(
  "does not restore a historical suspension over a newer read-and-Bash selection on %s",
  suiteTimeout,
  async (event) => {
    const home = await shellHome();
    const sessionManager = SessionManager.create(home.cwd, join(home.agentDir, "sessions"));
    const pi = await shellSession(home, { sessionManager });
    const { tools } = await modelRequest(pi);
    expect(tools).toEqual(expect.arrayContaining([...readAndBash, ...managedTools]));
    const first = sessionManager.getLeafId()!;
    if (event !== "tree") await pi.close();
    sessionManager.appendCustomEntry("taskcrew:managed-tools", { [command]: "suspended", [output]: "suspended" });
    sessionManager.appendMessage({
      role: "system",
      content: "",
      timestamp: Date.now(),
      toolsRemoved: tools.filter((name) => !readAndBash.includes(name)).map((name) => ({ name })),
    });
    sessionManager.appendMessage({ role: "user", content: "Continue with read and Bash.", timestamp: Date.now() });
    const latest = sessionManager.appendMessage(fauxAssistantMessage(PARENT_REPLY));
    let restored = pi;
    if (event === "tree") {
      await pi.session.navigateTree(first);
      await pi.session.navigateTree(latest);
    } else {
      const file = sessionManager.getSessionFile()!;
      if (event === "Enable") await writeSettings(home.agentDir, off);
      restored = await shellSession(home, event === "resume" ? {} : { sessionManager: SessionManager.open(file) });
      if (event === "resume") expect(await restored.runtime.switchSession(file)).toEqual({ cancelled: false });
      if (event === "Enable") {
        expectManagedHidden(await modelRequest(restored));
        await setManagedCommands(restored, "On");
      }
    }
    const request = await modelRequest(restored);
    expect(request.tools).toEqual([...readAndBash].sort());
    expectManagedHidden(request);
    expect(restored.selectionWrites).toEqual([]);
  },
);
