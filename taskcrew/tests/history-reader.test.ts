import { rm } from "node:fs/promises";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import {
  SessionManager,
  type ExtensionFactory,
  type ExtensionToolContext,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { readChildHistory, readTaskHistory } from "../src/history-reader.js";
import type { TaskStatus } from "../src/renderer.js";
import type { ToolActivity } from "../src/types.js";
import { progressOf } from "./support/activity.js";
import { delegationHome } from "./support/delegation.js";
import { promptHeadless } from "./support/headless-pi.js";
import { DAY_MS, writtenSession } from "./support/history.js";
import { resultFor, type Message } from "./support/saved-child.js";
import { writeFileIn } from "./support/temp-dir.js";

const read = (id: string) => fauxToolCall("read", { path: `/work/${id}.ts` }, { id });

async function savedHistory(...messages: Message[]) {
  const { agentDir } = await delegationHome();
  const { file } = await writtenSession(agentDir);
  const child = SessionManager.open(file);
  messages.forEach((message) => child.appendMessage(message));
  return { agentDir, file };
}

it("a call without a result is unfinished, next to one that has its own", async () => {
  const { file } = await savedHistory(
    fauxAssistantMessage([read("first"), read("second")], { stopReason: "toolUse" }),
    resultFor("second"),
  );

  const { state, calls } = await readChildHistory(file);

  expect(state).toBe("complete");
  expect(calls).toMatchObject([
    { number: 1, label: "Read first.ts", state: "unfinished" },
    { number: 2, label: "Read second.ts", state: "done" },
  ]);
});

it.each(["error", "aborted"] as const)("the calls of a message that ended with %s never ran", async (stopReason) => {
  const { file } = await savedHistory(
    fauxAssistantMessage([fauxText("Let me look."), read("first")], { stopReason }),
    fauxAssistantMessage([read("second")], { stopReason: "toolUse" }),
    resultFor("second"),
  );

  const { calls, messages } = await readChildHistory(file);

  expect(calls).toMatchObject([{ number: 1, label: "Read second.ts" }]);
  expect(messages).toEqual([{ text: "Let me look.", after: 0 }]);
});

it.each<["stop" | "aborted", boolean]>([
  ["stop", false],
  ["aborted", true],
])("what the child said last, ending with %s, is its reply and no message, even if it repeats one", async (...end) => {
  const [stopReason, isBrokenOff] = end;
  const { file } = await savedHistory(
    fauxAssistantMessage([fauxText("Same words."), read("first")], { stopReason: "toolUse" }),
    resultFor("first"),
    fauxAssistantMessage("Same words.", { stopReason }),
  );

  const { messages, reply } = await readChildHistory(file);

  expect(messages).toEqual([{ text: "Same words.", after: 0 }]);
  expect(reply).toEqual({ text: "Same words.", after: 1, isBrokenOff });
});

it("a reply after which the child went on is a message", async () => {
  const { file } = await savedHistory(fauxAssistantMessage("Not yet done."), fauxAssistantMessage("Done."));

  const { messages, reply } = await readChildHistory(file);

  expect(messages).toEqual([{ text: "Not yet done.", after: 0 }]);
  expect(reply).toMatchObject({ text: "Done.", after: 0 });
});

describe("the calls that a tool made", () => {
  const request = fauxAssistantMessage([read("a"), read("b")], { stopReason: "toolUse" });
  const nested = (id: string, overrides: Record<string, unknown> = {}) => ({
    id,
    name: "grep",
    arguments: { pattern: id },
    status: "ok",
    ...overrides,
  });
  const withNested = (calls: unknown, complete = true) => resultFor("a", "read", { nestedCalls: { calls, complete } });

  it("follow those of the model, with their arguments, outcomes and callers", async () => {
    const calls = [nested("a/1"), nested("a/1/1", { status: "error", error: "No match" }), nested("a/2")];
    const { file } = await savedHistory(
      request,
      withNested(calls),
      resultFor("b"),
      fauxAssistantMessage([fauxText("Next."), read("a")], { stopReason: "toolUse" }),
      withNested([nested("a/1")]),
    );

    const history = await readChildHistory(file);

    expect(history).toMatchObject({ state: "complete", messages: [{ text: "Next.", after: 5 }] });
    expect(history.calls).toMatchObject([
      { number: 1, place: "1", name: "read", state: "done", result: "ok" },
      { number: 2, place: "2", name: "read", state: "done" },
      { number: 3, place: "1/1", name: "grep", state: "done", args: "pattern: a/1" },
      { number: 4, place: "1/1/1", state: "failed", args: "pattern: a/1/1", result: "No match" },
      { number: 5, place: "1/2", state: "done" },
      { number: 6, place: "3", name: "read" },
      { number: 7, place: "3/1", name: "grep" },
    ]);
  });

  it("have the same places in Pi's events, whose order can differ", async () => {
    const tool = (name: string, execute: (path: string, ctx: ExtensionToolContext) => Promise<unknown>) => ({
      name,
      label: name,
      description: name,
      parameters: { type: "object", properties: { path: { type: "string" } } } as never,
      async execute(...[, params, , , ctx]: Parameters<ToolDefinition["execute"]>) {
        const { path } = params as { path: string };
        await execute(path, ctx);
        return { content: [{ type: "text" as const, text: path }], details: {} };
      },
    });
    const nesting: ExtensionFactory = (pi) => {
      pi.registerTool(tool("step", () => new Promise((resolve) => setTimeout(resolve, 20))));
      pi.registerTool(
        tool("steps", async (path, { executeTool }) => {
          for (const part of [1, 2]) await executeTool("step", { path: `${path}${part}` });
        }),
      );
    };
    const { file } = await savedHistory();
    // Providers can repeat an ID in a later reply.
    const request = [fauxToolCall("steps", { path: "a" }, { id: "x" }), fauxToolCall("steps", { path: "b" })];
    const events = [
      ...(await promptHeadless(file, request, { extensions: [nesting] })),
      ...(await promptHeadless(file, request.slice(0, 1), { extensions: [nesting] })),
    ];

    const live = progressOf(...events.filter(({ type }) => type.startsWith("tool_execution_"))).tools;
    const { state, calls: saved } = await readChildHistory(file);

    const pathsIn = (tools: ToolActivity[]) => tools.map(({ args }) => args!.replace("path: ", ""));
    expect(pathsIn(live)).toEqual(["a", "b", "a1", "b1", "a2", "b2", "a", "a1", "a2"]);
    expect(pathsIn(saved)).toEqual(["a", "b", "a1", "a2", "b1", "b2", "a", "a1", "a2"]);
    const placesIn = (tools: ToolActivity[]) =>
      tools.map(({ args, number, place = number }, index) => `${place ?? index + 1} ${args}`).toSorted();
    expect(placesIn(live)).toEqual(placesIn(saved));
    expect(state).toBe("complete");
  });

  it("tell which of their details were not saved", async () => {
    const tooLong = nested("a/1", { arguments: undefined, argumentsBytes: 9000 });
    const { file } = await savedHistory(request, withNested([tooLong, nested("a/2", { status: "unfinished" })], false));

    const { state, calls } = await readChildHistory(file);

    expect(state).toBe("incomplete");
    expect(calls.slice(2)).toMatchObject([
      { state: "done", args: expect.stringContaining("Not saved"), result: expect.stringContaining("Not saved") },
      { state: "unfinished", args: "pattern: a/2" },
    ]);
    expect(calls[3]).not.toHaveProperty("result");
  });

  it.each([
    ["no list", "damaged", 2],
    ["an entry without a name", [nested("a/1", { name: undefined }), nested("a/2")], 3],
  ])("are left out as far as they are damaged, with %s", async (_damage, calls, count) => {
    const { file } = await savedHistory(request, withNested(calls), resultFor("b"));

    expect((await readChildHistory(file)).calls).toHaveLength(count);
  });
});

it.each<[TaskStatus, string]>([
  ["completed", "incomplete"],
  ["failed", "complete"],
  ["cancelled", "complete"],
])("a history whose last saved message is a call is, for a %s task, %s", async (status, state) => {
  const { file } = await savedHistory(
    fauxAssistantMessage([read("first")], { stopReason: "toolUse" }),
    resultFor("first"),
  );

  const history = await readTaskHistory({ status, history: { file, startedAt: Date.now() } });

  expect(history).toMatchObject({ state, calls: [{ number: 1, state: "done" }] });
});

describe("a history whose file is gone", () => {
  const daysAgo = (days: number) => Date.now() - days * DAY_MS;

  it.each([
    ["missing", "the task ended within the default time", {}, daysAgo(20), daysAgo(13)],
    ["expired", "the task ended before the default time", {}, daysAgo(20), daysAgo(15)],
    ["expired", "the task ended before the configured time", { history: { retentionDays: 3 } }, daysAgo(4), daysAgo(4)],
    ["missing", "the configured time is longer", { history: { retentionDays: 30 } }, daysAgo(20), daysAgo(20)],
    ["expired", "the end is unknown and the start is before that time", {}, daysAgo(15), undefined],
    ["missing", "the end is unknown and the start is recent", {}, daysAgo(1), undefined],
    ["missing", "the settings cannot be read", { history: "broken" }, daysAgo(13), daysAgo(13)],
  ])("is %s if %s", async (state, _reason, settings, startedAt, endedAt) => {
    const { agentDir, file } = await savedHistory();
    await writeFileIn(agentDir, "taskcrew/settings.json", JSON.stringify(settings));
    await rm(file);

    const history = await readTaskHistory({
      status: "failed",
      history: { file, startedAt },
      ...(endedAt !== undefined && { endedAt }),
    });

    expect(history).toMatchObject({ state, calls: [], messages: [] });
  });
});
