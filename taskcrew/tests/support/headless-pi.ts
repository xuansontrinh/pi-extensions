import { fauxAssistantMessage, fauxProvider, type fauxToolCall } from "@earendil-works/pi-ai";
import {
  getAgentDir,
  SessionManager,
  type AgentSessionEvent,
  type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import { onTestFinished } from "vitest";
import { createOfflineSession, PARENT_REPLY } from "./display.js";

/** Continues a saved session without a terminal. Its model makes the calls and then replies. */
export async function promptHeadless(
  file: string,
  calls: ReturnType<typeof fauxToolCall>[],
  { extensions, mode = "print" }: { extensions: ExtensionFactory[]; mode?: "print" | "rpc" },
): Promise<AgentSessionEvent[]> {
  const model = fauxProvider();
  const sessionManager = SessionManager.open(file);
  const { session } = await createOfflineSession(model, {
    cwd: sessionManager.getCwd(),
    agentDir: getAgentDir(),
    sessionManager,
    extensions,
  });
  onTestFinished(() => session.dispose());
  const events: AgentSessionEvent[] = [];
  session.subscribe((event) => void events.push(event));
  await session.bindExtensions({ mode });
  model.setResponses([fauxAssistantMessage(calls, { stopReason: "toolUse" }), fauxAssistantMessage(PARENT_REPLY)]);
  await session.prompt("Go on.");
  return events;
}
