import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import type { ExtensionFactory, ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { readChildHistory, readTaskHistory } from "../src/history-reader.js";
import type { TaskStatus } from "../src/renderer.js";
import type { ToolActivity } from "../src/types.js";
import { progressOf } from "./support/activity.js";
import { promptHeadless } from "./support/headless-pi.js";
import { DAY_MS, recordOf, warningsOfCleanup } from "./support/history.js";
import { jsonl } from "./support/pi-events.js";
import { resultFor, savedHistory, type Message } from "./support/saved-child.js";
import { writeSettings } from "./support/settings.js";

const read = (id: string) => fauxToolCall("read", { path: `/work/${id}.ts` }, { id });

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

it("commands are described as they are while a task runs", async () => {
  const commands = ["git diff | head -50", "npm test && ./publish.sh"];
  const calls = commands.map((command) => fauxToolCall("bash", { command }, { id: command }));
  const { file } = await savedHistory(
    fauxAssistantMessage(calls, { stopReason: "toolUse" }),
    ...commands.map((command) => resultFor(command, "bash")),
  );

  const [diff, unclear] = (await readChildHistory(file)).calls;

  expect(diff).toMatchObject({ name: "bash", label: "View Git diff", args: "command: git diff | head -50" });
  expect(unclear).toMatchObject({ name: "bash", args: "command: npm test && ./publish.sh" });
  expect(unclear).not.toHaveProperty("label");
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
    ["has no arguments", { arguments: undefined }, { state: "done" }],
    ["was too long to be saved whole", { arguments: undefined, argumentsBytes: 9000 }, { state: "done" }],
    ["had not finished", { status: "unfinished" }, { state: "unfinished", args: "pattern: a/1" }],
  ])("make a history that claims to be complete incomplete if one %s, and stay in it", async (_what, left, shown) => {
    const { file } = await savedHistory(request, withNested([nested("a/1", left), nested("a/2")]), resultFor("b"));

    const { state, calls } = await readChildHistory(file);

    expect(state).toBe("incomplete");
    expect(calls).toMatchObject([
      { name: "read", state: "done", result: "ok" },
      { name: "read", state: "done", result: "ok" },
      { name: "grep", place: "1/1", ...shown },
      { name: "grep", place: "1/2", state: "done", args: "pattern: a/2" },
    ]);
  });

  it("are said to have too long arguments only if Pi saved the size of these", async () => {
    const withoutArguments = [{ argumentsBytes: 9000 }, {}, { argumentsBytes: "many" }].map((size, index) =>
      nested(`a/${index + 1}`, { arguments: undefined, ...size }),
    );
    const { file } = await savedHistory(request, withNested(withoutArguments, false), resultFor("b"));

    const { calls } = await readChildHistory(file);

    expect(calls.slice(2).map(({ args = "" }) => args.includes("too long"))).toEqual([true, false, false]);
  });

  it.each([
    ["no list", "damaged", 2],
    ["an entry without a name", [nested("a/1", { name: undefined }), nested("a/2")], 3],
    ["an entry with an empty ID", [nested(""), nested("a/2")], 3],
  ])("are left out as far as they are damaged, with %s", async (_damage, calls, count) => {
    const { file } = await savedHistory(request, withNested(calls), resultFor("b"));

    const history = await readChildHistory(file);

    expect(history.state).toBe("incomplete");
    expect(history.calls).toHaveLength(count);
  });

  it.each([
    ["an unknown status", { status: "fine" }, { state: "unfinished" }],
    ["an error that is no text", { status: "error", error: { code: 1 } }, { state: "failed" }],
    ["arguments that are no object", { arguments: null }, { state: "done" }],
  ])("make the history incomplete with %s, but stay in it", async (_damage, overrides, shown) => {
    const { file } = await savedHistory(request, withNested([nested("a/1", overrides)]), resultFor("b"));

    const { state, calls } = await readChildHistory(file);

    expect(state).toBe("incomplete");
    expect(calls).toMatchObject([{ state: "done" }, { state: "done" }, { name: "grep", place: "1/1", ...shown }]);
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
  const startedAt = Date.now() - 20 * DAY_MS;
  const completedAt = Date.now() - 4 * DAY_MS;

  it.each([
    ["expired if cleanup removed it", "expired", warningsOfCleanup],
    ["missing if something else did, however long ago the task ended", "missing", () => undefined],
  ])("is %s, whatever the retention is by then", async (_reason, state, cleanUp) => {
    const { agentDir, file } = await savedHistory();
    await writeFile(recordOf(file), jsonl({ pid: process.pid }, { completedAt }));
    await cleanUp(agentDir);
    await rm(file, { force: true });

    for (const retentionDays of [1, 30]) {
      await writeSettings(agentDir, { history: { retentionDays } });
      const history = await readTaskHistory({ status: "failed", history: { file, startedAt } });
      expect(history).toEqual({ state, calls: [], messages: [] });
    }
  });
});

describe("a damaged history", () => {
  const request = fauxAssistantMessage([read("a"), read("b")], { stopReason: "toolUse" });

  /** Changes the last entry with the text, as only something else than Pi does. */
  async function damagedHistory(messages: Message[], text: string, damage: (entry: any) => void) {
    const { file } = await savedHistory(...messages);
    const entries = (await readFile(file, "utf8"))
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line));
    damage(entries.findLast((entry) => JSON.stringify(entry).includes(text)));
    await writeFile(file, jsonl(...entries));
    return readChildHistory(file);
  }

  it.each<[string, (entry: any) => void]>([
    ["has no ID", (entry) => delete entry.id],
    ["has an empty ID", (entry) => (entry.id = "")],
    ["has the ID of another one", (entry) => (entry.id = entry.parentId)],
    ["has no message", (entry) => (entry.message = null)],
    ["has a message without a role", (entry) => delete entry.message.role],
    ["has a message with an empty role", (entry) => (entry.message.role = "")],
    ["has no list of content", (entry) => (entry.message.content = "Done.")],
  ])("is incomplete if its last entry %s, and keeps the calls before", async (_name, damage) => {
    const history = await damagedHistory(
      [request, resultFor("a"), resultFor("b"), fauxAssistantMessage("Done.")],
      "Done.",
      damage,
    );

    expect(history).toMatchObject({
      state: "incomplete",
      calls: [
        { label: "Read a.ts", state: "done" },
        { label: "Read b.ts", state: "done" },
      ],
    });
  });

  it("is incomplete if a call has no arguments, and keeps the others and the text", async () => {
    const said = fauxAssistantMessage([fauxText("Look."), read("a"), read("b")], { stopReason: "toolUse" });

    const history = await damagedHistory(
      [said, resultFor("a"), resultFor("b")],
      "Look.",
      ({ message }) => (message.content[1].arguments = null),
    );

    expect(history).toMatchObject({ state: "incomplete", messages: [{ text: "Look.", after: 0 }] });
    expect(history.calls).toMatchObject([
      { label: "Read b.ts", state: "done" },
      { name: "read", state: "done" },
    ]);
  });

  it.each(["id", "name"])("is incomplete if a call has an empty %s, which its result still tells", async (field) => {
    const history = await damagedHistory(
      [request, resultFor("a"), resultFor("b"), fauxAssistantMessage("Done.")],
      "/work/a.ts",
      ({ message }) => (message.content[0][field] = ""),
    );

    expect(history).toMatchObject({ state: "incomplete", reply: { text: "Done." } });
    expect(history.calls).toEqual([
      expect.objectContaining({ label: "Read b.ts", state: "done" }),
      expect.objectContaining({ name: "read", state: "done", result: "ok" }),
    ]);
  });

  it.each<[string, Partial<ToolActivity>, (message: any) => void]>([
    ["no role", { state: "unfinished" }, (message) => delete message.role],
    ["an empty call ID", { state: "unfinished" }, (message) => (message.toolCallId = "")],
    ["the ID of no call", { state: "unfinished" }, (message) => (message.toolCallId = "c")],
    ["an empty tool name", { state: "unfinished" }, (message) => (message.toolName = "")],
    ["a number for its text", { state: "done" }, ({ content }) => (content[0].text = 42)],
    ["no error flag", { state: "unfinished" }, (message) => delete message.isError],
    ["no time", { state: "done", result: "ok" }, (message) => delete message.timestamp],
  ])("is incomplete if a result has %s, and keeps what is left of it", async (_name, left, damage) => {
    const reply = fauxAssistantMessage("Done.");

    const history = await damagedHistory(
      [request, resultFor("a"), resultFor("b"), reply],
      '"toolCallId":"a"',
      ({ message }) => damage(message),
    );

    expect(history).toMatchObject({ state: "incomplete", reply: { text: "Done." } });
    expect(history.calls).toEqual([
      expect.objectContaining({ label: "Read a.ts", ...left }),
      expect.objectContaining({ label: "Read b.ts", state: "done", result: "ok" }),
    ]);
  });
});

it("the results of calls that share an ID and a name belong to them in their order", async () => {
  const calls = ["a", "b"].map((name) => fauxToolCall("read", { path: `/work/${name}.ts` }, { id: "same" }));
  const result = (text: string) => resultFor("same", "read", { content: [{ type: "text", text }] });
  const { file } = await savedHistory(
    fauxAssistantMessage(calls, { stopReason: "toolUse" }),
    result("First"),
    result("Second"),
  );

  expect((await readChildHistory(file)).calls).toMatchObject([
    { label: "Read a.ts", result: "First" },
    { label: "Read b.ts", result: "Second" },
  ]);
});

it.each([
  ["whose name is not one of a session", "notes.jsonl", (path: string, content: string) => writeFile(path, content)],
  ["that is a directory", `${randomUUID()}.jsonl`, (path: string) => mkdir(path)],
])("nothing is read from a path in the history %s", async (_what, name, create) => {
  const { file } = await savedHistory(fauxAssistantMessage("Done."));
  const path = join(dirname(file), name);
  await create(path, await readFile(file, "utf8"));

  expect(await readChildHistory(path)).toEqual({ state: "missing", calls: [], messages: [] });
});
