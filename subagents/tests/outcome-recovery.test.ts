import { createHash } from "node:crypto";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { completed, failed } from "./support/delegation.js";
import {
  countsIn,
  expectOneGroup,
  openSavedPi,
  overlappingCalls,
  rewriteResults,
  rowsOf,
  scout,
  tasks,
  type Pi,
} from "./support/display.js";

vi.mock("../src/runner.js");

// `delegate` sends all calls to the subagent tool.
vi.mock("@earendil-works/pi-ai", async (importOriginal) => {
  const ai = await importOriginal<typeof import("@earendil-works/pi-ai")>();
  const fauxToolCall: typeof ai.fauxToolCall = (name, input, options) =>
    ai.fauxToolCall("path" in input ? "read" : name, input, options);
  return { ...ai, fauxToolCall };
});

type Session = Awaited<ReturnType<typeof openSavedPi>>;
type Calls = Parameters<Pi["delegate"]>[0];

const REPLIES = ["Tokens expire late", "Totals are right", "Keys may collide", "Links work"];
const REPLACEMENT = "Two findings, details withheld";
const KNOWN = [REPLACEMENT, ...REPLIES];
const batch = [{ tasks: overlappingCalls }];

const UNAVAILABLE = /individual\s+(task\s+)?status(es)?\s+((is|are)\s+)?(unavailable|not\s+available)/gi;
const SHOWN_AS = { completed: /completed|✓/, failed: /failed|✗/, cancelled: /cancelled|⊘/ };
const statusIn = (rows: string) => Object.entries(SHOWN_AS).find(([, shown]) => shown.test(rows))?.[0];
const noticesIn = (group: string) => group.match(UNAVAILABLE) ?? [];

async function finishAll(pi: Pi, outcomes = REPLIES.map(completed)) {
  for (const run of [...pi.runs]) await pi.finish(run.options.task, outcomes[tasks.indexOf(run.options.task)]);
  await pi.parentReplied();
}

async function inEveryView({ pi, resume }: Session, check: (shown: Pi) => Promise<void>) {
  for (const open of [async () => pi, resume]) {
    const shown = await open();
    for (const change of [shown.settle, shown.toggleExpansion, shown.replaceRows]) {
      await change();
      await check(shown);
    }
  }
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
  for (const { task } of overlappingCalls) {
    expect(statusIn(rowsOf(task, group))).toBe(unavailable.includes(task) ? undefined : "completed");
  }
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
      expect(statusIn(rowsOf("Review docs", group))).toBe("completed");
    });
  });
});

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
    // Pi exits when a render throws, which would take the other tests down with it.
    const exit = vi.spyOn(process, "exit").mockReturnValue(undefined as never);
    onTestFinished(() => exit.mockRestore());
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
        const statuses = overlappingCalls.map(({ task }) => statusIn(rowsOf(task, group)));
        expect(statuses).toEqual(outcomes.map(({ status }) => status));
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
