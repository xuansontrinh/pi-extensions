import { readFile, writeFile } from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import { failed } from "./support/delegation.js";
import {
  answerTo,
  expectOneGroup,
  openSavedPi,
  overlappingCalls,
  scout,
  sequence,
  shownGroups,
  shownIn,
  tasks,
  type Pi,
} from "./support/display.js";

vi.mock("../src/runner.js");

const results = [answerTo("Review auth"), "Model overloaded", answerTo("Review cache")];

async function savedCalls() {
  const session = await openSavedPi();
  const { pi } = session;
  await pi.delegate(overlappingCalls);
  await pi.report("Review auth", "fetch");
  await pi.finish("Review cache");
  return session;
}

async function finishedCalls() {
  const session = await savedCalls();
  const { pi } = session;
  await pi.finish("Review billing", failed("Model overloaded"));
  await pi.finish("Review auth");
  await pi.parentReplied();
  return session;
}

async function expectRestored(pi: Pi, expected = results) {
  await expectOneGroup(pi, expected, results);
  const { conversation, live } = await pi.panes();
  expect(conversation + live).not.toMatch(/running|queued|fetch/);
}

describe("a resumed parent session", { timeout: 20_000 }, () => {
  it("shows each final result once in submission order, without running tasks or restoring live state", async () => {
    const { resume } = await finishedCalls();

    const resumed = await resume();

    await expectRestored(resumed);
    expect(resumed.runs).toEqual([]);
    resumed.command("/subagents");
    await resumed.settle();
    expect(resumed.screen()).toContain("No subagent tasks have run in this session.");
  });

  it("shows the same group as before, collapsed and expanded", async () => {
    const { pi, resume } = await finishedCalls();
    const views = async (shown: Pi) => {
      const collapsed = await shownGroups(shown);
      await shown.toggleExpansion();
      return [collapsed, await shownGroups(shown)];
    };

    const before = await views(pi);

    expect(before.map((groups) => groups.length)).toEqual([1, 1]);
    expect(await views(await resume())).toEqual(before);
  });

  it("shows the group of each turn with its own results although the turns used the same call IDs", async () => {
    const { pi, resume } = await openSavedPi();
    const turns = [tasks.slice(0, 2), tasks.slice(2)];
    for (const [index, turn] of turns.entries()) {
      await pi.delegate(turn.map(scout), 2 * (index + 1));
      for (const task of turn.toReversed()) await pi.finish(task);
      await pi.parentReplied();
    }

    const resumed = await resume();
    await resumed.replaceRows();

    const answers = tasks.map(answerTo);
    const groups = await shownGroups(resumed);
    expect(groups.map((group) => sequence(group, answers))).toEqual(turns.map((turn) => turn.map(answerTo)));
    expect(await shownIn(resumed, answers)).toEqual(answers);
  });

  it("shows the results again after switching to another session and back", async () => {
    const { pi, file } = await finishedCalls();
    await pi.runtime.newSession();
    await pi.settle();
    expect(await shownIn(pi, results)).toEqual([]);

    await pi.runtime.switchSession(file);
    await pi.settle();

    await expectRestored(pi);
  });

  it("shows a held result once after Pi closed while an earlier call was running", async () => {
    const { pi, resume } = await savedCalls();
    expect(await shownIn(pi, results)).toEqual([]);

    await expectRestored(await resume(), [answerTo("Review cache")]);
  });

  it("shows the results that were saved before Pi was killed in the middle of saving a turn", async () => {
    const { pi, file, resume } = await finishedCalls();
    await pi.close();
    const entries = (await readFile(file, "utf8")).trimEnd().split("\n");
    const replies = entries.filter((entry) => JSON.parse(entry).message?.role === "toolResult");
    await writeFile(file, `${entries.slice(0, entries.indexOf(replies[1]!) + 1).join("\n")}\n`);

    await expectRestored(await resume(), results.slice(0, 2));
  });

  it("gives the model only the calls and their replies, and saves no second copy of a reply", async () => {
    const { pi, sessionManager, resume } = await finishedCalls();
    const displayData = sessionManager
      .getEntries()
      .filter((entry) => entry.type === "custom" && entry.customType !== "note");
    expect(JSON.stringify(displayData)).not.toMatch(/Answer to/);

    const resumed = await resume();
    await resumed.ask("Carry on.");

    const context = resumed.contexts[0]!;
    expect(context.map(({ role }) => role)).toEqual([
      "user",
      "assistant",
      "toolResult",
      "toolResult",
      "toolResult",
      "assistant",
      "user",
    ]);
    expect(context.slice(0, 6)).toEqual([...pi.contexts[0]!, expect.objectContaining({ role: "assistant" })]);
    expect(sequence(JSON.stringify(context.map(({ content }) => content)), results)).toEqual(results);
  });
});
