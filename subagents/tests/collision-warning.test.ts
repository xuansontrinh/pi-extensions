import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  answerTo,
  gate,
  onlyGroup,
  openPi,
  openPiRunning,
  scout,
  sequence,
  shownGroups,
  type Pi,
} from "./support/display.js";
import { scoutHome } from "./support/inspection.js";

vi.mock("../src/runner.js");

// `delegate` numbers its calls and sends all of them to the subagent tool.
vi.mock("@earendil-works/pi-ai", async (importOriginal) => {
  const ai = await importOriginal<typeof import("@earendil-works/pi-ai")>();
  const fauxToolCall: typeof ai.fauxToolCall = (name, { id, ...input }, options) =>
    ai.fauxToolCall("path" in input ? "read" : name, input, id ? { id: String(id) } : options);
  return { ...ai, fauxToolCall };
});

const SHARED = "shared-id";
const NOTES = "Contents of the notes";
const readNotes = { path: "notes.md" };
const sharing = <T extends object>(call: T) => ({ ...call, id: SHARED });

/** The wording is free, but has to say that something shown may be wrong. */
const WARNING =
  /\b(incorrect|wrong|inaccurate|mislead|misattribut|misplaced|mixed|lose|lost|duplicat|unreliable|not match|not be (correct|accurate|reliable))/i;
const shownText = (pi: Pi) => pi.history().replace(/\s+/g, " ");

const answerReads =
  (ready?: Promise<void>): ExtensionFactory =>
  (pi) => {
    pi.on("tool_result", async ({ toolName }) => {
      if (toolName !== "read") return undefined;
      await ready;
      return { content: [{ type: "text", text: NOTES }], isError: false };
    });
  };

describe("a subagent call and a call of another tool that share an ID in one turn", { timeout: 30_000 }, () => {
  const ANSWER = answerTo("Review auth");
  const subagentCall = sharing(scout("Review auth"));
  const readCall = sharing(readNotes);

  describe.each([
    ["the subagent call first", [subagentCall, readCall]],
    ["the other call first", [readCall, subagentCall]],
  ])("with %s", (_order, calls) => {
    it.each([
      ["the subagent", ["subagent", "read"] as const],
      ["the other tool", ["read", "subagent"] as const],
    ])("warn the user and keep their own replies when %s finishes first", async (_name, order) => {
      const reading = gate();
      onTestFinished(reading.open);
      const pi = await openPiRunning(calls, { started: 1, extensions: [answerReads(reading.opened)] });
      const finish = { subagent: () => pi.finish("Review auth"), read: async () => reading.open() };
      for (const tool of order) {
        await finish[tool]();
        await pi.settle();
      }
      await pi.parentReplied();

      expect(shownText(pi)).toMatch(WARNING);
      expect(sequence(await onlyGroup(pi), [ANSWER, NOTES])).toEqual([ANSWER]);

      const context = pi.contexts[0]!;
      const replies = context.flatMap((message) => (message.role === "toolResult" ? [message] : []));
      const expected = calls.map((call) => ("path" in call ? ["read", NOTES] : ["subagent", ANSWER]));
      expect(
        replies.map(({ toolName, content }) => [toolName, ...sequence(JSON.stringify(content), [ANSWER, NOTES])]),
      ).toEqual(expected);
      expect(replies.map(({ toolCallId }) => toolCallId)).toEqual([SHARED, SHARED]);
      expect(context.map(({ role }) => role)).toEqual(["user", "assistant", "toolResult", "toolResult"]);
      expect(JSON.stringify(context)).not.toMatch(WARNING);
    });
  });

  it("leave the rendering of the other tool to Pi", async () => {
    const pi = await openPiRunning([subagentCall, readCall], { started: 1, extensions: [answerReads()] });
    await pi.finish("Review auth");
    await pi.parentReplied();

    const { extensions } = pi.runtime.services.resourceLoader.getExtensions();
    const { tools, toolRenderers = [] } = extensions.find((extension) => extension.tools.has("subagent"))!;
    expect([...tools.keys()]).toEqual(["subagent"]);
    const native = {};
    for (const resolve of toolRenderers) expect(resolve("read", () => native)).toBe(native);
  });
});

describe("the warning about a shared ID", { timeout: 30_000 }, () => {
  type Calls = Parameters<Pi["delegate"]>[0];

  it.each<[string, Calls[]]>([
    ["calls with different IDs", [[scout("Review auth"), readNotes]]],
    ["subagent calls that share an ID", [[sharing(scout("Review auth")), sharing(scout("Review billing"))]]],
    ["an ID that another tool uses in a later turn", [[sharing(scout("Review auth"))], [sharing(readNotes)]]],
    ["calls of other tools that share an ID", [[sharing(readNotes), sharing(readNotes), scout("Review auth")]]],
  ])("is not given for %s, but is for a later collision", async (_name, turns) => {
    const pi = await openPi(await scoutHome(), { extensions: [answerReads()] });
    async function run(calls: Calls) {
      const tasks = calls.flatMap(({ task }) => (task ? [task as string] : []));
      await pi.delegate(calls, pi.runs.length + tasks.length);
      for (const task of tasks) await pi.finish(task);
      await pi.parentReplied();
    }

    for (const calls of turns) await run(calls);
    expect(shownText(pi)).not.toMatch(WARNING);

    await run([sharing(scout("Review docs")), sharing(readNotes)]);
    expect(shownText(pi)).toMatch(WARNING);
    expect(sequence((await shownGroups(pi)).at(-1)!, [answerTo("Review docs"), NOTES])).toEqual([
      answerTo("Review docs"),
    ]);
  });
});
