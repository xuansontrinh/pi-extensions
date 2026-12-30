import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { SessionManager, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";
import { describeCall, renderGroup, unchangedDetails } from "../src/renderer.js";
import { describeOutcomes, GROUP_ENTRY, OUTCOMES_ENTRY, savedResults, shownTurns } from "../src/transcript.js";
import { NOW, taskView } from "./support/inspection.js";
import { groupWithoutStatuses, unreadable, withUnreadable } from "./support/outcomes.js";

const REPLY = "Tokens expire late";
const request = { agent: "scout", task: "Review auth" };
const otherRequest = { agent: "scout", task: "Review billing" };
const result = { content: [{ type: "text" as const, text: REPLY }], isError: false };
const outcomesWith = (saved: object) =>
  describeCall("single", [{ ...taskView({ ...request, status: "completed" }), ...saved }], result);
const outcomes = outcomesWith({});

interface Changes {
  requested?: typeof request;
  recorded?: typeof outcomes;
  changeRecord?: (entry: SessionEntry) => void;
  changeMessage?: (message: any) => any;
}

/** Leaves the rendering to the caller, so that a limit on its duration does not include the time that saving takes. */
function savedGroup({
  requested = request,
  recorded = outcomes,
  changeRecord,
  changeMessage = (message) => message,
}: Changes = {}) {
  const session = SessionManager.inMemory("/project");
  const call = fauxToolCall("subagent", requested, { id: "call-1" });
  const replyId = session.appendMessage(fauxAssistantMessage([call], { stopReason: "toolUse" }));
  const place = { replyId, position: 0 };
  const recordId = session.appendCustomEntry(OUTCOMES_ENTRY, describeOutcomes(place, recorded));
  changeRecord?.(session.getEntry(recordId)!);
  const message = {
    ...result,
    role: "toolResult",
    toolCallId: "call-1",
    toolName: "subagent",
    details: { ...recorded, place },
    timestamp: NOW,
  };
  const resultId = session.appendMessage(changeMessage(message));
  const group = session.getEntry(session.appendCustomEntry(GROUP_ENTRY, [resultId]))!;
  return () => renderGroup(shownTurns(session, group).flatMap(savedResults), { expanded: true });
}

it("a malformed task of four million characters does not hold up the group, which shows the reply once", () => {
  const render = savedGroup({
    changeMessage: (message) => ({ ...message, details: { ...message.details, tasks: ["#".repeat(4_000_000)] } }),
  });

  const start = performance.now();
  const rows = render();
  const elapsed = performance.now() - start;

  expect(rows[0]).toBe("TASKCREW  Results · 1 completed");
  expect(rows.filter((row) => row.includes(REPLY))).toHaveLength(1);
  expect(rows.some((row) => row.includes("##"))).toBe(false);
  expect(elapsed).toBeLessThan(1000);
}, 60_000);

it("a result whose details cannot be read keeps its status only if the request confirms the record", () => {
  const changeMessage = (message: unknown) => withUnreadable(message, "details");
  const rows = savedGroup({ changeMessage })();

  expect(rows[0]).toBe("TASKCREW  Results · 1 completed");
  expect(rows).toEqual(savedGroup()());
  expect(savedGroup({ changeMessage, requested: otherRequest })()).toEqual(groupWithoutStatuses(REPLY));
});

it("a record whose data cannot be read leaves the reply, shown once and without a status", () => {
  const changeRecord = (entry: SessionEntry) => void Object.defineProperty(entry, "data", unreadable);

  expect(savedGroup({ changeRecord })()).toEqual(groupWithoutStatuses(REPLY));
});

it("a recorded title that the call did not ask for is not shown unless the details of the result confirm it", () => {
  const recorded = outcomesWith({ title: "Token expiry" });
  const changeMessage = (message: unknown) => withUnreadable(message, "details");

  for (const changes of [{}, { changeMessage, requested: { ...request, title: "Token expiry" } }]) {
    const rows = savedGroup({ recorded, ...changes })();
    expect(rows[0]).toBe("TASKCREW  Results · 1 completed");
    expect(rows.join("\n")).toContain("Token expiry");
  }
  expect(savedGroup({ recorded, changeMessage })()).toEqual(groupWithoutStatuses(REPLY));
});

it.each([{ title: 7 }, { number: "3" }, { number: -1 }])("details with the malformed %j prove nothing", (saved) => {
  expect(unchangedDetails({ ...result, details: outcomesWith({ title: "Token expiry", number: 3 }) })).toBeDefined();
  expect(unchangedDetails({ ...result, details: outcomesWith(saved) })).toBeUndefined();
});

it("a model that cannot be read does not pass for the missing one of a task without a model", () => {
  expect(unchangedDetails({ ...result, details: outcomes })).toBeDefined();
  expect(unchangedDetails({ ...result, details: withUnreadable(outcomes, "tasks.0.model") })).toBeUndefined();

  const changeMessage = (message: unknown) => withUnreadable(message, "details.tasks.0.model");
  expect(savedGroup({ requested: otherRequest })()[0]).toBe("TASKCREW  Results · 1 completed");
  expect(savedGroup({ requested: otherRequest, changeMessage })()).toEqual(groupWithoutStatuses(REPLY));
});
