import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { SessionManager, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";
import { describeCall, renderGroup, unchangedDetails } from "../src/renderer.js";
import { describeOutcomes, GROUP_ENTRY, OUTCOMES_ENTRY, savedResults, shownTurns } from "../src/transcript.js";
import { NOW, taskView } from "./support/inspection.js";
import { unreadable, withUnreadable } from "./support/outcomes.js";

const REPLY = "Tokens expire late";
const request = { agent: "scout", task: "Review auth" };
const otherRequest = { agent: "scout", task: "Review billing" };
const result = { content: [{ type: "text" as const, text: REPLY }], isError: false };
const outcomes = describeCall("single", [taskView({ ...request, status: "completed" })], result);

interface Changes {
  requested?: typeof request;
  changeRecord?: (entry: SessionEntry) => void;
  changeMessage?: (message: any) => any;
}

/** Saves a call and its result, and returns what renders their group. */
function savedGroup({ requested = request, changeRecord, changeMessage = (message) => message }: Changes = {}) {
  const session = SessionManager.inMemory("/project");
  const call = fauxToolCall("subagent", requested, { id: "call-1" });
  const replyId = session.appendMessage(fauxAssistantMessage([call], { stopReason: "toolUse" }));
  const place = { replyId, position: 0 };
  const recordId = session.appendCustomEntry(OUTCOMES_ENTRY, describeOutcomes(place, outcomes));
  changeRecord?.(session.getEntry(recordId)!);
  const message = {
    ...result,
    role: "toolResult",
    toolCallId: "call-1",
    toolName: "subagent",
    details: { ...outcomes, place },
    timestamp: NOW,
  };
  const resultId = session.appendMessage(changeMessage(message));
  const group = session.getEntry(session.appendCustomEntry(GROUP_ENTRY, [resultId]))!;
  return () => renderGroup(shownTurns(session, group).flatMap(savedResults), { expanded: true });
}

const withoutStatus = [
  "Subagents: 1 call without statuses",
  "",
  "Result of the call (individual task statuses are unavailable)",
  REPLY,
];

it("a malformed task of four million characters does not hold up the group, which shows the reply once", () => {
  const render = savedGroup({
    changeMessage: (message) => ({ ...message, details: { ...message.details, tasks: ["#".repeat(4_000_000)] } }),
  });

  const start = performance.now();
  const rows = render();
  const elapsed = performance.now() - start;

  expect(rows[0]).toBe("Subagents: 1 completed");
  expect(rows.filter((row) => row.includes(REPLY))).toHaveLength(1);
  expect(rows.some((row) => row.includes("##"))).toBe(false);
  expect(elapsed).toBeLessThan(1000);
}, 60_000);

it("a result whose details cannot be read keeps its status only if the request confirms the record", () => {
  const changeMessage = (message: unknown) => withUnreadable(message, "details");
  const rows = savedGroup({ changeMessage })();

  expect(rows[0]).toBe("Subagents: 1 completed");
  expect(rows).toEqual(savedGroup()());
  expect(savedGroup({ changeMessage, requested: otherRequest })()).toEqual(withoutStatus);
});

it("a record whose data cannot be read leaves the reply, shown once and without a status", () => {
  const changeRecord = (entry: SessionEntry) => void Object.defineProperty(entry, "data", unreadable);

  expect(savedGroup({ changeRecord })()).toEqual(withoutStatus);
});

it("a model that cannot be read does not pass for the missing one of a task without a model", () => {
  expect(unchangedDetails({ ...result, details: outcomes })).toBeDefined();
  expect(unchangedDetails({ ...result, details: withUnreadable(outcomes, "tasks.0.model") })).toBeUndefined();

  const changeMessage = (message: unknown) => withUnreadable(message, "details.tasks.0.model");
  expect(savedGroup({ requested: otherRequest })()[0]).toBe("Subagents: 1 completed");
  expect(savedGroup({ requested: otherRequest, changeMessage })()).toEqual(withoutStatus);
});
