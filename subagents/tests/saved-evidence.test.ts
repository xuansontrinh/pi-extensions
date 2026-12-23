import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { describeCall, digestOf, type CallDetails } from "../src/renderer.js";
import type { RunResult } from "../src/runner.js";
import { describeOutcomes, OUTCOMES_ENTRY, type CallOutcomes } from "../src/transcript.js";
import { completed, failed } from "./support/delegation.js";
import { onlyGroup, openSavedPi, rewriteResults, scout, sequence, type Pi } from "./support/display.js";

vi.mock("../src/runner.js");

type Calls = Parameters<Pi["delegate"]>[0];
type Tasks = CallDetails["tasks"];
type Change = (outcomes: CallDetails) => object;
type StaleText = { output: string } | { error: string };

const SLOW_REPLY = "Tokens expire late";
const QUICK_REPLY = "Keys may collide";
const ERROR = "Model overloaded";
const REPLACEMENT = "Details withheld";
const STALE = "Text of an earlier run";
const NOTICE = "unavailable";
const CHOICES = ["acme/slow", "acme/quick", "acme/other", "\\blow\\b", "\\bmax\\b"];
const SHOWN = ["✓", "✗", "⊘", NOTICE, SLOW_REPLY, QUICK_REPLY, ERROR, REPLACEMENT, STALE, ...CHOICES];

/** Keeps the checksums matching, so that only the contents can give the change away. */
const changeTasks =
  (change: (tasks: Tasks) => Tasks): Change =>
  (outcomes) => {
    const tasks = change(outcomes.tasks);
    return { ...outcomes, tasks, digest: { ...outcomes.digest, tasks: digestOf([outcomes.mode, tasks]) } };
  };
const withEach = (changes: object) => changeTasks((tasks) => tasks.map((task) => ({ ...task, ...changes })));
const reversed = changeTasks((tasks) => tasks.toReversed());
/** Replies and errors have a checksum of their own, and the one of the tasks leaves them out. */
const withStale =
  (text: StaleText): Change =>
  (outcomes) => {
    const tasks = outcomes.tasks.map((task) => ({ ...task, ...text }));
    const { digest } = describeCall(outcomes.mode, tasks, { content: [], isError: false });
    return { ...outcomes, tasks, digest: { ...digest, content: outcomes.digest.content } };
  };
const withoutContentDigest: Change = ({ digest: { content, ...digest }, ...outcomes }) => ({ ...outcomes, digest });

const changeDetails =
  (change: (details: any) => any): ExtensionFactory =>
  (pi) => {
    pi.on("message_end", ({ message }) =>
      message.role === "toolResult" ? { message: { ...message, details: change(message.details) } } : undefined,
    );
  };
const removeDetails = changeDetails(() => undefined);
const replaceReply = rewriteResults("message_end", () => REPLACEMENT);

const auth = scout("Review auth");
const batchOf = (...choices: object[]) => [{ tasks: choices.map((choice) => ({ ...auth, ...choice })) }];
const models = batchOf({ model: "acme/slow" }, { model: "acme/quick" });
const levels = batchOf({ thinkingLevel: "low" }, { thinkingLevel: "max" });
const slow = completed(SLOW_REPLY);
const both = [slow, completed(QUICK_REPLY)];

/** Checks that the group shows one of the `allowed` sequences in every view after `change` to the saved record. */
async function expectShown(
  calls: Calls,
  results: RunResult[],
  change: Change,
  extensions: ExtensionFactory[],
  allowed: string[][],
  parts = SHOWN,
) {
  const { pi, sessionManager, resume } = await openSavedPi({ extensions });
  const save = sessionManager.appendCustomEntry.bind(sessionManager);
  let changes = 0;
  vi.spyOn(sessionManager, "appendCustomEntry").mockImplementation((type, data) => {
    if (type !== OUTCOMES_ENTRY) return save(type, data);
    changes++;
    const { place, outcomes } = data as CallOutcomes;
    return save(type, describeOutcomes(place, change(outcomes) as CallDetails));
  });
  await pi.delegate(calls, results.length);
  for (const [index, result] of results.entries()) pi.runs[index]!.finish(result);
  await pi.parentReplied();
  expect(changes).toBe(1);

  const expectAllowed = async (shown: Pi) => expect(allowed).toContainEqual(sequence(await onlyGroup(shown), parts));
  await pi.toggleExpansion();
  await expectAllowed(pi);
  await pi.replaceRows();
  await expectAllowed(pi);
  const resumed = await resume();
  await resumed.toggleExpansion();
  await expectAllowed(resumed);
}

describe("a saved record that contradicts the choices of the call", { timeout: 30_000 }, () => {
  const combined = [NOTICE, SLOW_REPLY, QUICK_REPLY];

  it.each<[string, Calls, ExtensionFactory, string[]]>([
    ["models, without details", models, removeDetails, ["acme/slow", "acme/quick"]],
    ["models, with details in the same order", models, changeDetails(reversed), ["acme/slow", "acme/quick"]],
    ["thinking levels, without details", levels, removeDetails, ["low", "max"]],
  ])("gives no task the reply of another when it reorders different %s", async (_name, calls, extension, choices) => {
    const own = ["✓", choices[0]!, SLOW_REPLY, "✓", choices[1]!, QUICK_REPLY];
    await expectShown(calls, both, reversed, [extension], [combined, own]);
  });

  it.each<[string, Calls, RunResult[], object, string[]]>([
    ["model for a call", [{ ...auth, model: "acme/slow" }], [slow], { model: "acme/other" }, [NOTICE, SLOW_REPLY]],
    [
      "thinking level for a call",
      [{ ...auth, thinkingLevel: "low" }],
      [slow],
      { thinkingLevel: "max" },
      [NOTICE, SLOW_REPLY],
    ],
    ["model for the tasks of a batch", models, both, { model: "acme/other" }, combined],
  ])("leaves the reply once with a notice when it has another %s", async (_name, calls, results, choice, expected) => {
    await expectShown(calls, results, withEach(choice), [removeDetails], [expected]);
  });
});

describe("a saved record that contradicts the result", { timeout: 30_000 }, () => {
  it.each<[string, Calls, RunResult[]]>([
    ["call", [auth], [slow]],
    ["batch", models, both],
  ])(
    "leaves the replaced reply of a %s with a notice when it lacks the digest of the original",
    async (...testCase) => {
      const [, calls, results] = testCase;
      const extensions = [removeDetails, replaceReply];
      await expectShown(calls, results, withoutContentDigest, extensions, [[NOTICE, REPLACEMENT]]);
    },
  );

  it.each<[string, Change, ExtensionFactory, RunResult, string[]]>([
    [
      "call a completed task failed against its intact details",
      withEach({ status: "failed" }),
      replaceReply,
      slow,
      ["✓", REPLACEMENT],
    ],
    [
      "call a completed task cancelled against its intact details",
      withEach({ status: "cancelled" }),
      replaceReply,
      slow,
      ["✓", REPLACEMENT],
    ],
    [
      "hide the final error by calling a failed task cancelled",
      withEach({ status: "cancelled" }),
      removeDetails,
      failed(ERROR),
      ["✗", ERROR],
    ],
  ])("does not %s", async (_name, change, extension, result, own) => {
    await expectShown([auth], [result], change, [extension], [own, [NOTICE, own[1]!]]);
  });

  it.each<[string, StaleText, RunResult, string[]]>([
    ["error next to the reply", { error: STALE }, slow, ["✓", SLOW_REPLY]],
    ["error instead of the final one", { error: STALE }, failed(ERROR), ["✗", ERROR]],
    ["output next to the final error", { output: STALE }, failed(ERROR), ["✗", ERROR]],
  ])("does not show a stale %s", async (_name, text, result, own) => {
    await expectShown([auth], [result], withStale(text), [removeDetails], [own]);
  });

  it("gives no task the cost of another when it reorders identical tasks", async () => {
    const results = both.map((result, index) => ({ ...result, usage: { ...result.usage, cost: index + 0.25 } }));
    const allowed = [["$0.25", "$1.25"], [NOTICE]];
    await expectShown(batchOf({}, {}), results, reversed, [removeDetails], allowed, [NOTICE, "\\$\\d\\.\\d\\d"]);
  });

  it("does not show a stale error for a completed task of a batch", async () => {
    const own = ["✗", "acme/slow", ERROR, "✓", "acme/quick", QUICK_REPLY];
    const results = [failed(ERROR), completed(QUICK_REPLY)];
    await expectShown(models, results, withStale({ error: STALE }), [removeDetails], [own]);
  });
});
