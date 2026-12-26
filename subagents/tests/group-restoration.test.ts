import type { TuiMode } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { GROUP_ENTRY } from "../src/transcript.js";
import { completed } from "./support/delegation.js";
import {
  answerTo,
  LARGE,
  openSavedPi,
  scout,
  sequence,
  shownGroups,
  shownIn,
  tasks,
  type Pi,
} from "./support/display.js";
import { unreadable } from "./support/outcomes.js";

vi.mock("../src/runner.js");

type SessionManager = Awaited<ReturnType<typeof openSavedPi>>["sessionManager"];
type Split = (resultIds: string[]) => string[][];

const TURNS = [tasks.slice(0, 3), tasks.slice(3)];
const PARTIAL_TURN = [tasks.slice(0, 2)];
const endOf = (task: string) => `End of ${task}`;
const longReply = (task: string) => [answerTo(task), ...Array<string>(6).fill("More details"), endOf(task)].join("\n");
const PARTS = tasks.flatMap((task) => [answerTo(task), endOf(task)]);

const savedResults = (manager: SessionManager) =>
  manager
    .getEntries()
    .flatMap(({ id, ...entry }) => ("message" in entry && entry.message.role === "toolResult" ? [id] : []));

/** Saves several entries instead of each one that lists the results of a group. */
function splitGroups(manager: SessionManager, split: Split) {
  const save = manager.appendCustomEntry.bind(manager);
  const splitUp: string[][] = [];
  vi.spyOn(manager, "appendCustomEntry").mockImplementation((type, data) => {
    const text = JSON.stringify(data);
    const listed = savedResults(manager).filter((id) => text.includes(id));
    if (listed.length < 2) return save(type, data);
    splitUp.push(listed);
    const listing = (part: string[]) =>
      JSON.parse(text, (_key, value) => (Array.isArray(value) && value.includes(listed[0]) ? part : value));
    return split(listed).map((part) => save(type, listing(part)))[0]!;
  });
  return splitUp;
}

async function finishTurns(pi: Pi) {
  for (const turn of TURNS) {
    await pi.delegate(turn.map(scout), pi.runs.length + turn.length);
    for (const task of turn.toReversed()) await pi.finish(task, completed(longReply(task)));
    await pi.parentReplied();
  }
}

async function expectGroups(pi: Pi, turns: string[][]) {
  const collapsed = turns.map((turn) => turn.map(answerTo));
  const expanded = turns.map((turn) => turn.flatMap((task) => [answerTo(task), endOf(task)]));
  for (const expected of [collapsed, expanded]) {
    expect((await shownGroups(pi)).map((group) => sequence(group, PARTS))).toEqual(expected);
    expect(await shownIn(pi, PARTS)).toEqual(expected.flat());
    await pi.toggleExpansion();
  }
}

async function goTo(pi: Pi, entryId: string) {
  await pi.runtime.session.navigateTree(entryId);
  await pi.replaceRows();
}

describe.each<TuiMode>(["regular", "fullscreen"])("the group of a turn in %s mode", { timeout: 40_000 }, (tuiMode) => {
  // Fullscreen mode has no scrollback, so the screen has to fit all expanded replies.
  const options = { tuiMode, size: { ...LARGE, rows: 100 } };

  it.each<[string, Split]>([
    ["an entry per result in reverse order", (ids) => ids.map((id) => [id]).toReversed()],
    ["the same entry twice", (ids) => [ids, ids]],
    ["entries that list more and more results", (ids) => ids.map((_id, index) => ids.slice(0, index + 1))],
  ])("is shown once on redraw, /tree and resume although the session has %s", async (_name, split) => {
    const { pi, sessionManager, resume } = await openSavedPi(options);
    const splitUp = splitGroups(sessionManager, split);
    await finishTurns(pi);
    const end = sessionManager.getLeafId()!;
    const results = savedResults(sessionManager);

    await pi.replaceRows();
    await expectGroups(pi, TURNS);
    await goTo(pi, results[1]!);
    await expectGroups(pi, PARTIAL_TURN);
    expect(splitUp).toEqual([results.slice(0, 3), results.slice(0, 2)]);
    expect(pi.runs).toHaveLength(tasks.length);

    const resumed = await resume();
    await expectGroups(resumed, PARTIAL_TURN);
    await goTo(resumed, end);
    await expectGroups(resumed, TURNS);
    expect(resumed.runs).toEqual([]);
  });

  it.each([
    ["the last group", [1]],
    ["every group", [0, 1]],
    ["only an earlier group", [0]],
  ])("is shown once after the next turn although %s on screen lost its list of results", async (_name, damaged) => {
    const { pi, sessionManager } = await openSavedPi(options);
    await finishTurns(pi);
    await expectGroups(pi, TURNS);
    const groups = sessionManager
      .getEntries()
      .filter((entry) => entry.type === "custom" && entry.customType === GROUP_ENTRY);
    for (const index of damaged) Object.defineProperty(groups[index], "data", unreadable);

    await pi.ask("Continue.");

    await expectGroups(pi, TURNS);
  });
});
