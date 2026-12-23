import { readFile, writeFile } from "node:fs/promises";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { RunResult } from "../src/runner.js";
import { completed, failed } from "./support/delegation.js";
import {
  expectOneGroup,
  openSavedPi,
  overlappingCalls,
  rewriteResults,
  rowsOf,
  scout,
  shownGroups,
  tasks,
  type Pi,
} from "./support/display.js";

vi.mock("../src/runner.js");

type Session = Awaited<ReturnType<typeof openSavedPi>>;
type Calls = Parameters<Pi["delegate"]>[0];
type Hook = Parameters<typeof rewriteResults>[0];

const using = (input: number, cost: number, result: RunResult): RunResult => ({
  ...result,
  usage: { ...result.usage, input, cost },
});
const RUNS = [
  using(1200, 0.11, completed("Tokens expire late")),
  using(2200, 0.22, failed("Model overloaded")),
  using(3200, 0.33, completed("Keys may collide")),
  using(4200, 0.44, completed("Links work")),
];
const REPLIES = RUNS.map(({ output, error }) => (output ?? error)!);
const STATUSES: string[] = RUNS.map(({ status }) => status);
const REPLACEMENT = "Two findings, details withheld";
const KNOWN = [REPLACEMENT, ...REPLIES];

const batch = [{ tasks: overlappingCalls }];
const twoBatches = [{ tasks: tasks.slice(0, 2).map(scout) }, { tasks: tasks.slice(2).map(scout) }];

async function finishedSession(calls: Calls, started: number, extensions: ExtensionFactory[] = []) {
  const session = await openSavedPi({ extensions });
  const { pi } = session;
  await pi.delegate(calls, started);
  for (const index of [...pi.runs.keys()].toReversed()) {
    // A hook that changes the usage in place must not reach the expected values.
    await pi.finish(tasks[index]!, structuredClone(RUNS[index]));
  }
  await pi.parentReplied();
  return session;
}

const SHOWN_AS = { completed: /completed|✓/, failed: /failed|✗/, cancelled: /cancelled|⊘/ };
const statusIn = (rows: string) => Object.entries(SHOWN_AS).find(([, shown]) => shown.test(rows))?.[0];

function expectOwnOutcomes(group: string, count: number) {
  for (const [index, task] of tasks.slice(0, count).entries()) {
    const rows = rowsOf(task, group);
    const { status, usage } = RUNS[index]!;
    expect(statusIn(rows)).toBe(status);
    expect(rows).toContain(`${usage.input / 1000}k`);
    expect(rows.match(/\$\d+\.\d\d/g)).toEqual([`$${usage.cost}`]);
  }
}

describe("a result whose details another extension", { timeout: 30_000 }, () => {
  const changeDetails =
    (hook: Hook, change: (details: any) => any): ExtensionFactory =>
    (pi) => {
      if (hook === "tool_result") pi.on(hook, ({ details }) => ({ details: change(details) }));
      else {
        pi.on(hook, ({ message }) =>
          message.role === "toolResult" ? { message: { ...message, details: change(message.details) } } : undefined,
        );
      }
    };

  const copyFirstDetails = (hook: Hook) => {
    let first: unknown;
    return changeDetails(hook, (details) => (first ??= details));
  };

  // The shape of the details is internal, so this finds the usage objects wherever they are.
  const changeUsageInPlace = (hook: Hook, changes: object) =>
    changeDetails(hook, (details) => {
      JSON.stringify(details, (key, value) => (key === "usage" ? Object.assign(value, changes) : value));
      return details;
    });

  async function inEveryView({ pi, resume }: Session, check: (shown: Pi) => Promise<void>) {
    for (const open of [async () => pi, resume]) {
      const shown = await open();
      for (const change of [shown.toggleExpansion, shown.replaceRows]) {
        await change();
        await check(shown);
      }
    }
  }

  describe.each<Hook>(["tool_result", "message_end"])("in %s", (hook) => {
    it.each<[string, Calls, number]>([
      ["single calls", overlappingCalls, 3],
      ["batches", twoBatches, 4],
    ])("copies between %s keeps its own outcomes and replies", async (_name, calls, count) => {
      const session = await finishedSession(calls, count, [copyFirstDetails(hook)]);

      await inEveryView(session, async (shown) => {
        const group = await expectOneGroup(shown, REPLIES.slice(0, count), KNOWN);
        expectOwnOutcomes(group, count);
        tasks.slice(0, count).forEach((task, index) => expect(rowsOf(task, group)).toContain(REPLIES[index]));
      });
    });

    it("copies between batches while replacing their text shows only the new text", async () => {
      const extensions = [copyFirstDetails(hook), rewriteResults(hook, () => REPLACEMENT)];
      const session = await finishedSession(twoBatches, 4, extensions);

      await inEveryView(session, async (shown) => {
        expectOwnOutcomes(await expectOneGroup(shown, [REPLACEMENT, REPLACEMENT], KNOWN), 4);
      });
    });

    it.each([
      ["other numbers", { input: 987_654, cost: 99 }],
      ["no numbers", { input: null, cost: null }],
    ])("changes in place to have %s as usage keeps its own usage", async (_name, changes) => {
      const session = await finishedSession(batch, 3, [changeUsageInPlace(hook, changes)]);

      await inEveryView(session, async (shown) => {
        expectOwnOutcomes(await expectOneGroup(shown, REPLIES.slice(0, 3), KNOWN), 3);
      });
    });
  });
});

describe("saved outcome records", { timeout: 30_000 }, () => {
  type Damage = (record: unknown) => unknown[];

  const withValues = (record: unknown, change: (value: unknown, key: string) => unknown): unknown =>
    JSON.parse(JSON.stringify(record, (key, value) => change(value, key)));
  const contradict = (record: unknown) =>
    withValues(record, (value) => (value === "completed" ? "failed" : value === "failed" ? "completed" : value));

  const unusable: [string, Damage][] = [
    ["are missing", () => []],
    ["are null", () => [null]],
    ["are text", () => ["garbage"]],
    ["are empty", () => [{}]],
    [
      "have null for nested data",
      (record) => [withValues(record, (value, key) => (key && Object(value) === value ? null : value))],
    ],
    ["have lists of null", (record) => [withValues(record, (value) => (Array.isArray(value) ? [null] : value))]],
    [
      "have unknown statuses",
      (record) => [withValues(record, (value) => (STATUSES.includes(value as string) ? "paused" : value))],
    ],
  ];

  const doubtful: [string, Damage][] = [
    ["are missing", () => []],
    [
      "list the tasks in another order",
      (record) => [withValues(record, (value) => (Array.isArray(value) ? value.toReversed() : value))],
    ],
    ["have a usage that is text", (record) => [withValues(record, (value, key) => (key === "usage" ? "free" : value))]],
    ["are followed by contradicting ones", (record) => [record, contradict(record)]],
    ["follow contradicting ones", (record) => [contradict(record), record]],
  ];

  const isRecord = (entry: any) =>
    entry.type === "custom" && STATUSES.some((status) => JSON.stringify(entry.data)?.includes(`"${status}"`));

  async function resumeWithFirstTurnDamaged({ pi, file, resume }: Session, damage: Damage) {
    await pi.close();
    const lines = (await readFile(file, "utf8")).trimEnd().split("\n");
    const [header, ...entries] = lines.map((line) => JSON.parse(line));
    const [, secondTurn] = entries.filter(({ message }) => message?.role === "assistant");
    const firstTurn = entries.slice(0, entries.indexOf(secondTurn));
    expect(firstTurn.some(isRecord)).toBe(true);

    const edited = entries.flatMap((entry) => {
      // The details of a result repeat its record and could make up for the damage.
      if (entry.message?.role === "toolResult") delete entry.message.details;
      if (!firstTurn.includes(entry) || !isRecord(entry)) return [entry];
      return damage(entry.data).map((data, copy) => ({ ...entry, id: copy ? `${entry.id}-${copy}` : entry.id, data }));
    });
    const chained = edited.map((entry, index) => ({ ...entry, parentId: edited[index - 1]?.id ?? null }));
    await writeFile(file, [header, ...chained].map((entry) => `${JSON.stringify(entry)}\n`).join(""));
    return resume();
  }

  const UNAVAILABLE = /individual\s+(task\s+)?status(es)?\s+((is|are)\s+)?(unavailable|not\s+available)/i;

  function expectNoStatuses(group: string) {
    expect(group).toMatch(UNAVAILABLE);
    expect(statusIn(group)).toBeUndefined();
  }

  /** A record can stay verifiable in spite of its damage, so a true status is as good as the notice. */
  function expectNoFalseStatus(group: string) {
    const statuses = overlappingCalls.map(({ task }) => statusIn(rowsOf(task, group)));
    statuses.forEach((status, index) => expect([STATUSES[index], undefined]).toContain(status));
    if (statuses.includes(undefined)) expect(group).toMatch(UNAVAILABLE);
  }

  const replaced = [rewriteResults("message_end", () => REPLACEMENT)];

  it.each(unusable)(
    "that %s leave the combined result once, with a notice instead of statuses",
    async (_name, damage) => {
      const resumed = await resumeWithFirstTurnDamaged(await finishedSession(batch, 3, replaced), damage);

      for (const change of [resumed.settle, resumed.toggleExpansion, resumed.replaceRows]) {
        await change();
        expectNoStatuses(await expectOneGroup(resumed, [REPLACEMENT], KNOWN));
      }
    },
  );

  it.each(doubtful)("that %s give no task a false status or the reply of another", async (_name, damage) => {
    const resumed = await resumeWithFirstTurnDamaged(await finishedSession(batch, 3), damage);
    await resumed.toggleExpansion();

    const group = await expectOneGroup(resumed, REPLIES.slice(0, 3), KNOWN);
    // The combined result of a batch is JSON that rightly names the statuses and replies of all tasks.
    const individual = group.replace(/\[\{"[^]*\}\s*\]/, "");
    expectNoFalseStatus(individual);
    overlappingCalls.forEach(({ task }, index) => {
      const shown = REPLIES.filter((reply) => rowsOf(task, individual).includes(reply));
      expect([[], [REPLIES[index]]]).toContainEqual(shown);
    });
  });

  it.each(unusable)("that %s while Pi is open do not break the results on screen", async (_name, damage) => {
    // Pi exits when a render throws, which would take the other tests down with it.
    const exit = vi.spyOn(process, "exit").mockReturnValue(undefined as never);
    onTestFinished(() => exit.mockRestore());
    const { pi, sessionManager } = await finishedSession(batch, 3, replaced);
    for (const entry of sessionManager.getEntries()) {
      if (entry.type === "custom" && isRecord(entry)) [entry.data] = damage(entry.data);
      if (entry.type === "message" && entry.message.role === "toolResult") delete entry.message.details;
    }

    await pi.replaceRows();

    expect(exit).not.toHaveBeenCalled();
    expectNoFalseStatus(await expectOneGroup(pi, [REPLACEMENT], KNOWN));
  });

  it("that are missing for one turn take nothing from the statuses of another", async () => {
    const session = await finishedSession(batch, 3, replaced);
    await session.pi.delegate([scout("Review docs")], 4);
    await session.pi.finish("Review docs", RUNS[3]);
    await session.pi.parentReplied();

    const resumed = await resumeWithFirstTurnDamaged(session, () => []);

    const [damaged = "", intact = ""] = await shownGroups(resumed);
    expectNoStatuses(damaged);
    expect(statusIn(rowsOf("Review docs", intact))).toBe("completed");
    expect(intact).not.toMatch(UNAVAILABLE);
  });
});
