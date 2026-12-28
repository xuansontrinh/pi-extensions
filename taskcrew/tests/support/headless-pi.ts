import { fauxAssistantMessage, fauxProvider, type fauxToolCall } from "@earendil-works/pi-ai";
import {
  createAgentSessionFromServices,
  createAgentSessionServices,
  getAgentDir,
  ModelRuntime,
  SessionManager,
  type AgentSessionEvent,
  type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import { onTestFinished } from "vitest";
import { PARENT_REPLY } from "./display.js";

/** Continues a saved session without a terminal. Its model makes the calls and then replies. */
export async function promptHeadless(
  file: string,
  calls: ReturnType<typeof fauxToolCall>[],
  { extensions, mode = "print" }: { extensions: ExtensionFactory[]; mode?: "print" | "rpc" },
): Promise<AgentSessionEvent[]> {
  const model = fauxProvider();
  const modelRuntime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false });
  modelRuntime.registerNativeProvider(model.provider);
  const sessionManager = SessionManager.open(file);
  const services = await createAgentSessionServices({
    cwd: sessionManager.getCwd(),
    agentDir: getAgentDir(),
    modelRuntime,
    resourceLoaderOptions: { noExtensions: true, extensionFactories: extensions },
  });
  const { session } = await createAgentSessionFromServices({ services, sessionManager, model: model.getModel() });
  onTestFinished(() => session.dispose());
  const events: AgentSessionEvent[] = [];
  session.subscribe((event) => void events.push(event));
  await session.bindExtensions({ mode });
  model.setResponses([fauxAssistantMessage(calls, { stopReason: "toolUse" }), fauxAssistantMessage(PARENT_REPLY)]);
  await session.prompt("Go on.");
  return events;
}
