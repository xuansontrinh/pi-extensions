import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";
import { GROUP_ENTRY, isSavedRun, shownTurns, ungroupedTurns } from "../src/transcript.js";
import { NOW } from "./support/inspection.js";
import { unreadable } from "./support/outcomes.js";

const requests = ["Review auth", "Review billing"].map((task) => ({ agent: "scout", task }));

function savedTurn() {
  const session = SessionManager.inMemory("/project");
  const calls = requests.map((request, index) => fauxToolCall("subagent", request, { id: `call-${index}` }));
  const replyId = session.appendMessage(fauxAssistantMessage(calls, { stopReason: "toolUse" }));
  const results = calls.map(({ id, name }) =>
    session.appendMessage({
      role: "toolResult",
      toolCallId: id,
      toolName: name,
      content: [{ type: "text", text: "Done" }],
      isError: false,
      timestamp: NOW,
    }),
  );
  return { session, calls, replyId, results };
}

it("a group still shows its turn when one of the results that it lists cannot be read", () => {
  const { session, replyId, results } = savedTurn();
  const listed = Object.defineProperty([...results], 0, unreadable);
  const group = session.getEntry(session.appendCustomEntry(GROUP_ENTRY, listed))!;

  expect(shownTurns(session, group).map((turn) => turn.replyId)).toEqual([replyId]);
  expect(ungroupedTurns(session)).toEqual([]);
});

it("a saved call is recognized by its arguments next to one whose arguments cannot be read", () => {
  const { session, calls } = savedTurn();
  const [damaged, intact] = calls.map((call) => call.arguments);
  Object.defineProperty(calls[0], "arguments", unreadable);

  expect(isSavedRun(session, intact)).toBe(true);
  expect(isSavedRun(session, damaged)).toBe(false);
});
