import type { TuiMode } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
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
  it.each<[string, Split]>([
    ["an entry per result in reverse order", (ids) => ids.map((id) => [id]).toReversed()],
    ["the same entry twice", (ids) => [ids, ids]],
    ["entries that list more and more results", (ids) => ids.map((_id, index) => ids.slice(0, index + 1))],
  ])("is shown once on redraw, /tree and resume although the session has %s", async (_name, split) => {
    // Fullscreen mode has no scrollback, so the screen has to fit all expanded replies.
    const { pi, sessionManager, resume } = await openSavedPi({ tuiMode, size: { ...LARGE, rows: 100 } });
    const splitUp = splitGroups(sessionManager, split);
    for (const turn of TURNS) {
      await pi.delegate(turn.map(scout), pi.runs.length + turn.length);
      for (const task of turn.toReversed()) await pi.finish(task, completed(longReply(task)));
      await pi.parentReplied();
    }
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
});
