import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { writtenSession } from "../support/history.js";
import { resultFor } from "../support/saved-child.js";
import type { ScenarioContext } from "./harness.js";

export function useHistoryProfile({ agentDir, onCleanup }: ScenarioContext) {
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  onCleanup(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
  });
}

export const historyReply = "Synthetic history reply.";

export async function writeSyntheticHistory(agentDir: string, calls: number) {
  const session = await writtenSession(agentDir);
  const child = SessionManager.open(session.file);
  for (let index = 1; index <= calls; index++) {
    const id = `call-${index}`;
    const call = fauxToolCall("read", { path: `example-${index}.txt` }, { id });
    child.appendMessage(fauxAssistantMessage([call], { stopReason: "toolUse" }));
    child.appendMessage(resultFor(id));
  }
  child.appendMessage(fauxAssistantMessage(historyReply));
  await session.complete();
  return session;
}
