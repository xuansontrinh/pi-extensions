import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { loadConfig } from "./src/config.js";
import { createScheduler } from "./src/scheduler.js";
import { createSubagentTool, SUBAGENT_TOOL, type ToolContext } from "./src/tool.js";

type SubagentTool = ReturnType<typeof createSubagentTool>;

export default function subagentExtension(pi: ExtensionAPI): void {
  let session: { tool: Promise<SubagentTool>; controller: AbortController; calls: Set<Promise<unknown>> } | undefined;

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

  pi.registerTool({
    ...SUBAGENT_TOOL,
    async execute(
      toolCallId: string,
      params: unknown,
      signal: AbortSignal | undefined,
      onUpdate: unknown,
      ctx: ToolContext,
    ) {
      session ??= openSession();
      const { tool, calls } = session;
      const call = tool.then((ready) => ready.execute(toolCallId, params, signal, onUpdate, ctx));
      calls.add(call);
      try {
        return await call;
      } finally {
        calls.delete(call);
      }
    },
  });

  // Pi can exit as soon as the handlers return, so child processes must be gone by then.
  pi.on("session_shutdown", async () => {
    const closing = session;
    session = undefined;
    closing?.controller.abort();
    await Promise.allSettled(closing?.calls ?? []);
  });
}
