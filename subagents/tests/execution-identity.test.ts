import { SessionManager, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import type { RunResult } from "../src/runner.js";
import { completed, failed } from "./support/delegation.js";
import {
  expectOneGroup,
  expectRows,
  onlyGroup,
  openPiRunning,
  openSavedPi,
  rowsOf,
  scout,
  sequence,
  sharingId,
  taskRows,
  tasks,
  type Pi,
} from "./support/display.js";
import { liveAndResumed, SHOWN_AS } from "./support/outcomes.js";

vi.mock("../src/runner.js");

const FINDINGS = ["First finding", "Second finding", "Third finding", "Fourth finding"];
const { completed: COMPLETED, failed: FAILED, cancelled: CANCELLED } = SHOWN_AS;
const SHOWN_STATUSES = [COMPLETED, FAILED, COMPLETED, COMPLETED];

function numberedResult(index: number): RunResult {
  const result = (index === 1 ? failed : completed)(FINDINGS[index]!);
  return { ...result, usage: { ...result.usage, cost: index + 0.25 } };
}

const [auth, billing, cache, docs] = tasks.map(scout) as [Call, Call, Call, Call];
type Call = ReturnType<typeof scout>;
const identicalTasks = Array<string>(3).fill(auth.task);
const identicalCalls = identicalTasks.map(scout).map(sharingId);
const otherTool = { path: "notes.md" };
const mixedCalls = [auth, otherTool, { tasks: [billing, cache] }, otherTool, docs].map(sharingId);

const costsIn = (text: string) => text.match(/\$\d+\.\d\d/g) ?? [];

async function finishInReverse(pi: Pi) {
  for (const [index, run] of [...pi.runs.entries()].toReversed()) {
    run.finish(numberedResult(index));
    await pi.settle();
  }
  await pi.parentReplied();
}

async function expectOwnResults(pi: Pi, shownTasks: string[]) {
  const count = shownTasks.length;
  const group = await expectOneGroup(pi, FINDINGS.slice(0, count), FINDINGS);
  expectRows(group, SHOWN_STATUSES.slice(0, count), shownTasks);
  taskRows(group).forEach((rows, index) => {
    expect(rows).toContain(FINDINGS[index]);
    expect(costsIn(rows)).toEqual([`$${index}.25`]);
  });
}

describe("calls that share an ID in one turn", { timeout: 30_000 }, () => {
  it.each([
    ["different", tasks.slice(0, 3)],
    ["identical", identicalTasks],
  ])("each show their own live progress when they are %s", async (_name, shownTasks) => {
    const pi = await openPiRunning(shownTasks.map(scout).map(sharingId));
    const expectLive = async (expected: RegExp[]) => {
      const { live } = await pi.panes();
      expected.forEach((pattern, index) => expect(rowsOf(shownTasks[index]!, live, index + 1)).toMatch(pattern));
    };
    for (const [index, name] of ["grep", "find", "fetch"].entries()) {
      pi.runs[index]!.options.onProgress?.({
        usage: numberedResult(index).usage,
        output: "",
        tools: [{ name, state: "running" }],
      });
    }
    await pi.settle();
    await expectLive([/(running|▶)[^]*grep/, /(running|▶)[^]*find/, /(running|▶)[^]*fetch/]);

    pi.runs[1]!.finish(numberedResult(1));
    await pi.settle();
    await expectLive([/(running|▶)[^]*grep/, FAILED, /(running|▶)[^]*fetch/]);
  });

  it.each([
    ["identical calls", identicalCalls, identicalTasks],
    ["single calls, a batch and calls of another tool", mixedCalls, tasks],
  ])("run together and give their own results in submission order: %s", async (_name, calls, shownTasks) => {
    const pi = await openPiRunning(calls, { started: shownTasks.length });
    await finishInReverse(pi);
    await pi.toggleExpansion();

    await expectOwnResults(pi, shownTasks);
    const replies = pi.contexts[0]!.filter((message) => message.role === "toolResult" && message.toolName !== "read");
    const contents = JSON.stringify(replies.map(({ content }) => content));
    expect(sequence(contents, FINDINGS)).toEqual(FINDINGS.slice(0, shownTasks.length));
  });

  it("do not lend their outcome to an identical call that was blocked", async () => {
    let calls = 0;
    const blockSecondCall: ExtensionFactory = (api) => {
      api.on("tool_call", () => (++calls === 2 ? { block: true, reason: "Blocked by policy" } : undefined));
    };
    const session = await openSavedPi({ extensions: [blockSecondCall] });
    await session.pi.delegate(identicalCalls, 2);
    await finishInReverse(session.pi);

    await liveAndResumed(session, async (shown) => {
      await shown.toggleExpansion();
      const group = await expectOneGroup(shown, [FINDINGS[0]!, "Blocked by policy", FINDINGS[1]!]);
      expect(group.split("Blocked by policy").map(costsIn)).toEqual([["$0.25"], ["$1.25"]]);
    });
  });
});

describe("a saved turn whose calls share an ID", { timeout: 30_000 }, () => {
  const CHANGED = ["Changed result 1", "Changed result 2", "Changed result 3"];

  function replaceResults(): ExtensionFactory {
    let count = 0;
    let details: any;
    return (api) => {
      api.on("message_end", ({ message }) => {
        if (message.role !== "toolResult" || message.toolName !== "subagent") return undefined;
        // With the same details in every result, only its position identifies it.
        details ??= message.details;
        return { message: { ...message, content: [{ type: "text", text: CHANGED[count++]! }], details } };
      });
    };
  }

  async function finishedTurn(extensions: ExtensionFactory[] = []) {
    const session = await openSavedPi({ extensions });
    await session.pi.delegate(mixedCalls, 4);
    await finishInReverse(session.pi);
    return session;
  }

  it("is restored with the results of each call, without running, saving or sending any twice", async () => {
    const { pi, sessionManager, resume } = await finishedTurn();
    const displayData = sessionManager.getEntries().filter(({ type }) => type === "custom");
    expect(JSON.stringify(displayData)).not.toMatch(/(First|Third|Fourth) finding/);

    const resumed = await resume();
    await resumed.toggleExpansion();
    await expectOwnResults(resumed, tasks);
    await resumed.ask("Carry on.");

    expect(resumed.runs).toEqual([]);
    expect(resumed.contexts[0]!.slice(0, -2)).toEqual(pi.contexts[0]);
  });

  it("keeps the status of each task when the results are replaced", async () => {
    await liveAndResumed(await finishedTurn([replaceResults()]), async (shown) => {
      await shown.replaceRows();
      expectRows(await expectOneGroup(shown, CHANGED, [...CHANGED, ...FINDINGS]), SHOWN_STATUSES);
    });
  });

  it.each<[string, (pi: Pi, lastReply: string, file: string) => Promise<unknown>]>([
    [
      "Pi was killed before the end of the turn",
      (pi, lastReply, file) => pi.runtime.switchSession(SessionManager.open(file).createBranchedSession(lastReply)!),
    ],
    ["/tree went back into the turn", (pi, lastReply) => pi.runtime.session.navigateTree(lastReply)],
  ])("shows the available replaced results with their own statuses after %s", async (_name, reach) => {
    const { pi, sessionManager, file } = await finishedTurn([replaceResults()]);
    const replies = sessionManager
      .getEntries()
      .filter(({ type, ...entry }) => type === "message" && JSON.stringify(entry).includes("Changed result"));

    await reach(pi, replies[1]!.id, file);
    await pi.replaceRows();

    const group = await expectOneGroup(pi, CHANGED.slice(0, 2), [...CHANGED, ...FINDINGS]);
    expectRows(group, SHOWN_STATUSES.slice(0, 3));
    expect(group).not.toContain("Review docs");
    expect(pi.runs).toHaveLength(4);
  });

  it("tells the finished one of identical calls from those that closing Pi cancelled", async () => {
    const { pi, resume } = await openSavedPi({ extensions: [replaceResults()] });
    await pi.delegate(identicalCalls);
    pi.runs[1]!.finish(numberedResult(0));
    await pi.settle();

    const resumed = await resume();

    expectRows(await onlyGroup(resumed), [CANCELLED, COMPLETED, CANCELLED], identicalTasks);
    expect(resumed.runs).toEqual([]);
  });
});
