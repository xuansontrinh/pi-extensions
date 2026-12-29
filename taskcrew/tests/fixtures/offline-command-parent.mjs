import assert from "node:assert/strict";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import {
  createAgentSessionRuntime,
  InteractiveMode,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

export async function withCommandParent(cwd, agentDir, use) {
  const jiti = createJiti(import.meta.url);
  const { default: taskcrew } = await jiti.import("../../index.ts");
  const { createTaskLifecycle } = await jiti.import("../../src/lifecycle.ts");
  const { createTaskBoard } = await jiti.import("../../src/tool.ts");
  const { createOfflineSession } = await jiti.import("../support/offline-pi.ts");
  const lifecycle = createTaskLifecycle({ board: createTaskBoard() });
  const model = fauxProvider();
  const runtime = await createAgentSessionRuntime(
    (options) =>
      createOfflineSession(model, {
        ...options,
        settingsManager: SettingsManager.inMemory({ quietStartup: true, defaultProjectTrust: "always" }),
        extensions: [(pi) => taskcrew(pi, { lifecycle })],
      }),
    { cwd, agentDir, sessionManager: SessionManager.inMemory(cwd) },
  );
  const noop = () => {};
  const mode = new InteractiveMode(runtime, {
    terminal: {
      start: noop,
      stop: noop,
      write: noop,
      async drainInput() {},
      columns: 100,
      rows: 30,
      kittyProtocolActive: false,
      moveBy: noop,
      hideCursor: noop,
      showCursor: noop,
      clearLine: noop,
      clearFromCursor: noop,
      clearScreen: noop,
      setTitle: noop,
      setProgress: noop,
      setProgramStatus: noop,
    },
  });
  const { session } = runtime;
  try {
    await mode.init();
    assert(session.getActiveToolNames().includes("taskcrew_command"), "Pi must register the managed command tool");
    await use(lifecycle, async (input) => {
      const call = fauxToolCall("taskcrew_command", input, { id: "owned" });
      model.setResponses([fauxAssistantMessage([call], { stopReason: "toolUse" }), fauxAssistantMessage("Done.")]);
      await session.prompt("Run the command.");
      const reply = session.messages.find((message) => message.role === "toolResult" && message.toolCallId === "owned");
      const text = reply?.content.find(({ type }) => type === "text")?.text;
      assert(reply && !reply.isError && text !== undefined, `Pi must accept the managed command: ${text}`);
      return text;
    });
  } finally {
    try {
      await runtime.dispose();
    } finally {
      mode.stop();
    }
  }
}
