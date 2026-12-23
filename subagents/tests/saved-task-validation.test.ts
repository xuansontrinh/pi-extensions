import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";
import { describeCall, renderGroup } from "../src/renderer.js";
import { describeOutcomes, GROUP_ENTRY, OUTCOMES_ENTRY, savedResults, shownTurns } from "../src/transcript.js";
import { NOW, taskView } from "./support/inspection.js";

const REPLY = "Tokens expire late";

it("a malformed task of four million characters does not hold up the group, which shows the reply once", () => {
  const session = SessionManager.inMemory("/project");
  const request = { agent: "scout", task: "Review auth" };
  const call = fauxToolCall("subagent", request, { id: "call-1" });
  const replyId = session.appendMessage(fauxAssistantMessage([call], { stopReason: "toolUse" }));
  const place = { replyId, position: 0 };
  const result = { content: [{ type: "text" as const, text: REPLY }], isError: false };
  const outcomes = describeCall("single", [taskView({ ...request, status: "completed" })], result);
  session.appendCustomEntry(OUTCOMES_ENTRY, describeOutcomes(place, outcomes));
  const resultId = session.appendMessage({
    ...result,
    role: "toolResult",
    toolCallId: "call-1",
    toolName: "subagent",
    details: { ...outcomes, place, tasks: ["#".repeat(4_000_000)] },
    timestamp: NOW,
  });
  const group = session.getEntry(session.appendCustomEntry(GROUP_ENTRY, [resultId]))!;
  const turns = shownTurns(session, group);

  const start = performance.now();
  const rows = renderGroup(turns.flatMap(savedResults), { expanded: true });
  const elapsed = performance.now() - start;

  expect(rows[0]).toBe("Subagents: 1 completed");
  expect(rows.filter((row) => row.includes(REPLY))).toHaveLength(1);
  expect(rows.some((row) => row.includes("##"))).toBe(false);
  expect(elapsed).toBeLessThan(1000);
}, 60_000);
