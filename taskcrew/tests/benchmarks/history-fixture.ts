import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { writtenSession } from "../support/history.js";
import { resultFor } from "../support/saved-child.js";
import { setScopedEnv } from "../support/scoped-env.js";
import type { ScenarioContext } from "./harness.js";

export function useHistoryProfile({ agentDir, onCleanup }: ScenarioContext) {
  setScopedEnv("PI_CODING_AGENT_DIR", agentDir, onCleanup);
}

export const historyReply = "Synthetic history reply.";

export async function writeSyntheticHistory(agentDir: string, calls: number) {
  const warnings: string[] = [];
  const session = await writtenSession(agentDir, warnings);
  const child = SessionManager.open(session.file);
  for (let index = 1; index <= calls; index++) {
    const id = `call-${index}`;
    const call = fauxToolCall("read", { path: `example-${index}.txt` }, { id });
    child.appendMessage(fauxAssistantMessage([call], { stopReason: "toolUse" }));
    child.appendMessage(resultFor(id));
  }
  child.appendMessage(fauxAssistantMessage(historyReply));
  await session.complete();
  if (warnings.length) throw new Error("Synthetic history completion warned");
  return session;
}
