import { createHash } from "node:crypto";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { completed, failed } from "./support/delegation.js";
import {
  countsIn,
  expectOneGroup,
  openPi,
  openSavedPi,
  overlappingCalls,
  rewriteResults,
  rowsOf,
  scout,
  tasks,
  type Pi,
} from "./support/display.js";
import { scoutHome } from "./support/inspection.js";
import {
  inEveryView,
  interceptExit,
  noticesIn,
  statusesIn,
  statusIn,
  unreadable,
  type Session,
} from "./support/outcomes.js";

vi.mock("../src/runner.js");

type Calls = Parameters<Pi["delegate"]>[0];

const REPLIES = ["Tokens expire late", "Totals are right", "Keys may collide", "Links work"];
const REPLACEMENT = "Two findings, details withheld";
const KNOWN = [REPLACEMENT, ...REPLIES];
const batch = [{ tasks: overlappingCalls }];

async function finishAll(pi: Pi, outcomes = REPLIES.map(completed)) {
  for (const run of [...pi.runs]) await pi.finish(run.options.task, outcomes[tasks.indexOf(run.options.task)]);
  await pi.parentReplied();
}

interface SavedRecord {
  place: unknown;
  outcomes: { mode: string; tasks: any; digest: { content: string; tasks: string } };
  digest: string;
}

const checksum = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function withTasks({ place, outcomes }: SavedRecord, savedTasks: unknown): SavedRecord {
  const digest = { ...outcomes.digest, tasks: checksum([outcomes.mode, savedTasks]) };
  const changed = { ...outcomes, tasks: savedTasks, digest };
  return { place, outcomes: changed, digest: checksum([place, changed]) };
}

const contradict = (record: SavedRecord) =>
  withTasks(
    record,
    record.outcomes.tasks.map((task: object) => ({ ...task, status: "failed" })),
  );

/** Gives each record of the task to `change` when the extension saves it, and saves what that returns instead. */
function interceptRecords({ sessionManager }: Session, task: string, change: (record: SavedRecord) => unknown) {
  const save = sessionManager.appendCustomEntry.bind(sessionManager);
  const intercepted: { type: string; record: SavedRecord }[] = [];
  vi.spyOn(sessionManager, "appendCustomEntry").mockImplementation((type, data) => {
    const text = JSON.stringify(data) ?? "";
    if (!text.includes(task) || !/"(completed|failed)"/.test(text)) return save(type, data);
    const record = structuredClone(data) as SavedRecord;
    intercepted.push({ type, record });
    return save(type, change(record));
  });
  return {
    save,
    first() {
      const [first] = intercepted;
      if (!first) throw new Error(`The extension saved no record of ${task}.`);
      // Otherwise the checksums of the changed records would not match either.
      expect(withTasks(first.record, first.record.outcomes.tasks)).toEqual(first.record);
      return first;
    },
  };
}

/** All tasks have completed, so any other status is a guess. */
function expectStatuses(group: string, unavailable: string[]) {
  const expected = overlappingCalls.map(({ task }) => (unavailable.includes(task) ? undefined : "completed"));
  expect(statusesIn(group)).toEqual(expected);
  expect(noticesIn(group)).toHaveLength(unavailable.length);
  expect(group).not.toMatch(/failed|✗|cancelled|⊘/);
}

describe("the outcome record of a call", { timeout: 30_000 }, () => {
  const FIRST = tasks[0]!;
  type Change = (record: SavedRecord) => unknown;
  type Add = (save: (record: SavedRecord) => void, record: SavedRecord, manager: Session["sessionManager"]) => void;

  /** Pi has saved the result of the first call when it announces that of the second, which is when `addLate` runs. */
  async function finishedCalls(change: Change, addLate: Add = () => {}) {
    let results = 0;
    const addAfterFirstResult: ExtensionFactory = (pi) => {
      pi.on("message_end", ({ message }) => {
        if (message.role === "toolResult" && ++results === 2) add(addLate);
      });
    };
    const session = await openSavedPi({ extensions: [addAfterFirstResult] });
    const records = interceptRecords(session, FIRST, change);
    function add(addRecords: Add) {
      const { type, record } = records.first();
      addRecords((added) => void records.save(type, added), record, session.sessionManager);
    }
    await session.pi.delegate(overlappingCalls);
    await finishAll(session.pi);
    records.first();
    return { session, add };
  }

  const expectInEveryView = (session: Session, unavailable: string[]) =>
    inEveryView(session, async (shown) => {
      expectStatuses(await expectOneGroup(shown, REPLIES.slice(0, 3), KNOWN), unavailable);
    });

  it.each<[string, string[], Change, Add?]>([
    ["gives a notice, not a failure, when it is lost before Pi saves the result", [FIRST], () => null],
    [
      "gives a notice, not a failure, when it is changed before Pi saves the result",
      [FIRST],
      (record) => ({ ...contradict(record), digest: record.digest }),
    ],
    ["is used when it was saved after the result", [], () => null, (save, record) => save(record)],
    [
      "is rejected when a conflicting one was saved after the result",
      [FIRST],
      (record) => record,
      (save, record) => save(contradict(record)),
    ],
    [
      "is used when a conflicting one is in another branch",
      [],
      () => null,
      (save, record, manager) => {
        const leaf = manager.getLeafId()!;
        save(contradict(record));
        manager.branch(leaf);
        save(record);
      },
    ],
  ])("%s", async (_name, unavailable, change, addLate) => {
    const { session } = await finishedCalls(change, addLate);

    await expectInEveryView(session, unavailable);
  });

  it("is used when a conflicting one was saved in a later turn", async () => {
    const { session, add } = await finishedCalls(
      () => null,
      (save, record) => save(record),
    );
    add((save, record) => save(contradict(record)));

    await expectInEveryView(session, []);
  });

  it("that is lost is told from calls that were blocked or failed before they ran", async () => {
    const blockBilling: ExtensionFactory = (pi) => {
      pi.on("tool_call", ({ input }) =>
        "task" in input && input.task === "Review billing" ? { block: true, reason: "Blocked by policy" } : undefined,
      );
    };
    const session = await openSavedPi({ extensions: [blockBilling] });
    const records = interceptRecords(session, FIRST, () => null);
    const unknownAgent = { agent: "nobody", task: "Review cache" };
    await session.pi.delegate([scout(FIRST), scout("Review billing"), unknownAgent, scout("Review docs")], 2);
    await finishAll(session.pi);
    records.first();

    const expected = [REPLIES[0]!, "Blocked by policy", REPLIES[3]!];
    await inEveryView(session, async (shown) => {
      const group = await expectOneGroup(shown, expected, [...KNOWN, "Blocked by policy"]);
      const [lost = "", others = ""] = group.split("Blocked by policy");
      expect(noticesIn(lost)).toHaveLength(1);
      expect(noticesIn(others)).toEqual([]);
      expect(others).toContain("nobody");
      // Calls that never ran get no number.
      expect(statusIn(rowsOf("Review docs", group, 2))).toBe("completed");
    });
  });
});

it("a blocked call keeps its text and the next outcome if its error flag cannot be read when recorded", async () => {
  const blockFirst: ExtensionFactory = (pi) => {
    pi.on("tool_call", ({ input }) =>
      "task" in input && input.task === tasks[0] ? { block: true, reason: "Blocked by policy" } : undefined,
    );
    const setFlag = (message: object, flag: PropertyDescriptor) => {
      if ("toolCallId" in message && message.toolCallId === "call-1") {
        Object.defineProperty(message, "isError", { configurable: true, ...flag });
      }
    };
    // The subagent extension gets the same object in between. Pi itself could not go on without the flag.
    pi.on("message_start", ({ message }) => setFlag(message, unreadable));
    pi.on("message_end", ({ message }) => setFlag(message, { value: true }));
  };
  const pi = await openPi(await scoutHome(), { extensions: [blockFirst] });
  await pi.delegate(overlappingCalls.slice(0, 2), 1);
  await finishAll(pi);

  expect(pi.history()).not.toContain("The value is gone");
  const group = await expectOneGroup(pi, ["Blocked by policy", REPLIES[1]!], [...KNOWN, "Blocked by policy"]);
  expect(group).toMatch(/^Subagents: 1 completed · 1 call without statuses/);
  expect(statusIn(rowsOf(tasks[1]!, group, 1))).toBe("completed");
}, 30_000);

describe("a saved outcome record with matching checksums", { timeout: 30_000 }, () => {
  const each = (changes: object) => (saved: object[]) => saved.map((task) => ({ ...task, ...changes }));

  it.each<[string, (saved: any[]) => unknown]>([
    ["null instead of tasks", () => null],
    ["text instead of tasks", () => "none"],
    ["null as each task", (saved) => saved.map(() => null)],
    ["numbers as task names", each({ task: 7 })],
    ["an unknown status", each({ status: "paused" })],
    ["no usage", each({ usage: null })],
    ["text as usage", each({ usage: "free" })],
    ["text as cost", (saved) => saved.map((task) => ({ ...task, usage: { ...task.usage, cost: "free" } }))],
  ])("but %s leaves the combined result once, with a notice instead of statuses", async (_name, change) => {
    const exit = interceptExit();
    const session = await openSavedPi({ extensions: [rewriteResults("message_end", () => REPLACEMENT)] });
    const records = interceptRecords(session, tasks[0]!, (record) => withTasks(record, change(record.outcomes.tasks)));
    await session.pi.delegate(batch, 3);
    await finishAll(session.pi);
    records.first();

    await inEveryView(session, async (shown) => {
      expect(exit).not.toHaveBeenCalled();
      const group = await expectOneGroup(shown, [REPLACEMENT], KNOWN);
      expect(noticesIn(group)).toHaveLength(1);
      expect(statusIn(group)).toBeUndefined();
    });
  });
});

describe("a result whose tool name another extension changes", { timeout: 30_000 }, () => {
  const rename =
    (from: string, to: string): ExtensionFactory =>
    (pi) => {
      pi.on("message_end", ({ message }) =>
        message.role === "toolResult" && message.toolName === from
          ? { message: { ...message, toolName: to } }
          : undefined,
      );
    };
  const outcomes = [completed(REPLIES[0]!), failed(REPLIES[1]!), completed(REPLIES[2]!)];

  describe.each<[string, Calls]>([
    ["single calls", overlappingCalls],
    ["a batch", batch],
  ])("for %s", (_name, calls) => {
    it.each<[string, ExtensionFactory[], string[]]>([
      ["reply", [], REPLIES.slice(0, 3)],
      ["replaced reply", [rewriteResults("message_end", () => REPLACEMENT)], calls.map(() => REPLACEMENT)],
    ])("stays in the group with its %s and statuses", async (_reply, extensions, shownReplies) => {
      const session = await openSavedPi({ extensions: [...extensions, rename("subagent", "report")] });
      await session.pi.delegate(calls, 3);
      await finishAll(session.pi, outcomes);

      await inEveryView(session, async (shown) => {
        const group = await expectOneGroup(shown, shownReplies, KNOWN);
        expect(statusesIn(group)).toEqual(outcomes.map(({ status }) => status));
        expect(noticesIn(group)).toEqual([]);
      });
    });
  });

  it("stays out of the group when the call was to another tool", async () => {
    const session = await openSavedPi({ extensions: [rename("read", "subagent")] });
    await session.pi.delegate([scout(tasks[0]!), { path: "missing-notes.md" }], 1);
    await finishAll(session.pi);

    await inEveryView(session, async (shown) => {
      const group = await expectOneGroup(shown, [REPLIES[0]!], KNOWN);
      expect(group).not.toMatch(/ENOENT|missing-notes/);
      expect(countsIn(group)).toContain(1);
      expect(noticesIn(group)).toEqual([]);
    });
  });
});
