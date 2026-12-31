import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { SessionManager, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import taskcrew from "../index.js";
import { NUMBERS_ENTRY } from "../src/transcript.js";
import { dispatchRuns, inspectTasks } from "./support/activity.js";
import { answerRuns, completed } from "./support/delegation.js";
import {
  blockTask,
  createOfflineSession,
  gate,
  LARGE,
  openPi,
  openSavedPi,
  overlappingCalls,
  PARENT_REPLY,
  scout,
  sequence,
  sharingId,
  SMALL,
  type Pi,
} from "./support/display.js";
import { KEYS, patient, scoutHome, taskView } from "./support/inspection.js";
import { liveAndResumed } from "./support/outcomes.js";

vi.mock("../src/runner.js");

const [auth, billing, cache] = overlappingCalls as [Call, Call, Call];
type Call = ReturnType<typeof scout>;
const TITLE = "Invoice rounding";
const titledBilling = { ...billing, title: TITLE };
const docs = scout("Review docs");

const labelsIn = (text: string) => sequence(text, ["scout", "nobody", "#\\d+", TITLE]);

const blockAuth = blockTask(auth.task);

async function finishAll(pi: Pi) {
  for (const { finished, options } of [...pi.runs]) if (!finished) await pi.finish(options.task);
  await pi.parentReplied();
}

describe("the number of a task", { timeout: 20_000 }, () => {
  it("is not given to a call that was blocked, and counts titled tasks", async () => {
    const session = await openSavedPi({ extensions: [blockAuth] });
    await session.pi.delegate([auth, { tasks: [titledBilling, cache] }, docs], 3);
    await finishAll(session.pi);

    const ran = ["scout", TITLE, "scout", "#2", "scout", "#3"];
    const results = ["#1", "scout", TITLE, "#2", "scout", "#3", "scout"];
    await liveAndResumed(session, async (shown) => {
      expect(labelsIn((await shown.panes()).conversation)).toEqual(["scout", ...ran, ...results]);
    });
  });

  const skippedCalls = [
    { reason: "was blocked", skipped: auth, extensions: [blockAuth] },
    { reason: "has an unknown agent", skipped: { ...auth, agent: "nobody" }, extensions: [] },
  ];
  it.each(skippedCalls.flatMap((call) => [LARGE, SMALL].map((size) => ({ ...call, size }))))(
    "is its own from start to end after a call that $reason, at $size.columns×$size.rows",
    async ({ skipped, ...options }) => {
      const pi = await openPi(await scoutHome({ subagentExecution: "foreground" }), options);
      pi.hideSpinner();
      await pi.delegate([skipped, billing, cache, docs], 3);
      dispatchRuns(pi);

      const ran = ["scout", "#1", "scout", "#2", "scout", "#3"];
      const { conversation, live } = await pi.panes();
      expect(labelsIn(conversation)).toEqual([skipped.agent, ...ran]);
      // A small terminal has no room for all three tasks, so any of them may be left out, but not all.
      if (options.size === SMALL) expect(labelsIn(live).join(" ")).toMatch(/^(?:(#[1-3] scout)(?!.*\1)(?: |$))+$/);
      else expect(labelsIn(live)).toEqual(["#3", "scout", "#2", "scout", "#1", "scout"]);

      const clears = pi.scrollbackClears();
      await finishAll(pi);
      await pi.ask("Carry on.");
      expect(pi.scrollbackClears()).toBe(clears);
      const labels = labelsIn((await pi.panes()).conversation);
      expect(labels.slice(0, 1 + ran.length)).toEqual([skipped.agent, ...ran]);
      expect(labels.slice(-ran.length)).toEqual(["#1", "scout", "#2", "scout", "#3", "scout"]);
    },
  );

  /** Until the call for auth is decided, the calls after it wait too. */
  async function delegateUndecided(
    calls: Parameters<Pi["delegate"]>[0],
    started: number,
    policies: ExtensionFactory[],
  ) {
    const decision = gate();
    const enterPolicy = vi.fn();
    const delayAuth: ExtensionFactory = (pi) => {
      pi.on("tool_call", async ({ input }) => {
        if (!("task" in input) || input.task !== auth.task) return;
        enterPolicy();
        await decision.opened;
      });
    };
    const pi = await openPi(await scoutHome({ subagentExecution: "foreground" }), {
      size: SMALL,
      extensions: [delayAuth, ...policies],
    });
    onTestFinished(decision.open);
    pi.hideSpinner();
    const delegated = pi.delegate(calls, started);
    await vi.waitFor(() => expect(enterPolicy).toHaveBeenCalledOnce(), patient);
    // The calls are on screen only after Pi's next frame.
    await pi.settle();
    async function decide() {
      decision.open();
      await delegated;
      dispatchRuns(pi);
    }
    return { pi, decide };
  }

  const untitled = [auth, billing, cache, docs];
  const titled = ["scout", TITLE];
  const titledQueue = { ...scout("Review queue"), title: TITLE };
  it.each([
    {
      name: "the first call is blocked",
      calls: untitled,
      policies: [blockAuth],
      started: 3,
      pending: [],
      labels: ["scout", "scout", "#1", "scout", "#2", "scout", "#3"],
    },
    {
      name: "the first call is allowed",
      calls: untitled,
      policies: [],
      started: 4,
      pending: [],
      labels: ["scout", "#1", "scout", "#2", "scout", "#3", "scout", "#4"],
    },
    {
      name: "a call among titled tasks is blocked",
      calls: [{ tasks: [titledBilling, cache] }, auth, titledQueue, docs],
      policies: [blockAuth],
      started: 4,
      pending: titled,
      labels: [...titled, "scout", "#2", "scout", ...titled, "scout", "#4"],
    },
  ])("does not cost the scrollback if $name after a delay", async ({ calls, started, policies, pending, labels }) => {
    const { pi, decide } = await delegateUndecided(calls, started, policies);
    expect(labelsIn(pi.history())).toEqual(pending);

    await decide();
    expect(labelsIn((await pi.panes()).conversation)).toEqual(labels);

    await finishAll(pi);
    await pi.ask("Carry on.");
    expect(labelsIn((await pi.panes()).conversation).slice(0, labels.length)).toEqual(labels);
    expect(pi.scrollbackClears()).toBe(0);
  });

  it("is expected from the start before a call to another tool, and corrected if the call is blocked", async () => {
    const { pi, decide } = await delegateUndecided([auth, { path: "missing.md" }, billing], 1, [blockAuth]);
    expect(labelsIn(pi.history())).toEqual(["scout", "#1"]);

    await decide();

    expect(labelsIn((await pi.panes()).conversation)).toEqual(["scout", "scout", "#1"]);
  });

  it("does not count calls to other tools, neither before nor after the first task is allowed", async () => {
    const read = { path: "missing.md" };
    const { pi, decide } = await delegateUndecided([read, auth, read, billing, read], 2, []);
    const numbered = ["scout", "#1", "scout", "#2"];
    expect(labelsIn(pi.history())).toEqual(numbered);

    await decide();

    const { conversation, live } = await pi.panes();
    expect(labelsIn(conversation)).toEqual(numbered);
    expect(labelsIn(live)).toEqual(["#2", "scout", "#1", "scout"]);
  });

  it("is that of its own call in a resumed session although the calls share an ID", async () => {
    const { pi, resume } = await openSavedPi();
    await pi.delegate([auth, billing].map(sharingId));
    await finishAll(pi);

    const numbered = ["scout", "#1", "scout", "#2"];
    const results = ["#1", "scout", "#2", "scout"];
    expect(labelsIn((await (await resume()).panes()).conversation)).toEqual([...numbered, ...results]);
  });

  it.each(["direct", "nested"])(
    "continues on an SDK resume without binding extensions when the first call is %s",
    async (kind) => {
      const home = await scoutHome({ subagentExecution: "foreground" });
      const sessionManager = SessionManager.inMemory(home.cwd);
      answerRuns(() => completed("The finding"));
      const delegate: ExtensionFactory = (pi) => {
        pi.registerTool({
          name: "delegate",
          label: "Delegate",
          description: "Delegates a batch to TaskCrew.",
          parameters: { type: "object", properties: {} },
          async execute(_id, _params, _signal, _onUpdate, ctx) {
            return (await ctx.executeTool("subagent", { tasks: [billing] })).result;
          },
        });
      };
      const calls = [
        fauxToolCall("subagent", { tasks: [auth] }),
        kind === "direct" ? fauxToolCall("subagent", { tasks: [billing] }) : fauxToolCall("delegate", {}),
      ];
      for (const call of calls) {
        const model = fauxProvider();
        model.setResponses([
          fauxAssistantMessage([call], { stopReason: "toolUse" }),
          fauxAssistantMessage(PARENT_REPLY),
        ]);
        const { session } = await createOfflineSession(model, {
          ...home,
          sessionManager,
          extensions: [taskcrew, delegate],
        });
        try {
          await session.prompt("Delegate the work.");
        } finally {
          session.dispose();
        }
      }

      const saved = sessionManager
        .getEntries()
        .flatMap((entry) => (entry.type === "custom" && entry.customType === NUMBERS_ENTRY ? [entry.data] : []));
      expect(saved).toMatchObject([{ numbers: [1] }, { numbers: [2] }]);
    },
  );

  it("is not used again after going back to before the task, not even in a resumed session", async () => {
    const { pi, sessionManager, resume } = await openSavedPi();
    await pi.delegate([auth]);
    await finishAll(pi);
    const beforeSecond = sessionManager.getLeafId()!;
    await pi.delegate([billing], 2);
    await finishAll(pi);
    await pi.runtime.session.navigateTree(beforeSecond);
    await pi.ask("Carry on.");

    const resumed = await resume();
    expect(labelsIn((await resumed.panes()).conversation)).toEqual(["scout", "#1", "#1", "scout"]);
    await resumed.delegate([cache]);

    const { conversation, live } = await resumed.panes();
    expect(labelsIn(conversation)).toEqual(["scout", "#1", "#1", "scout", "scout", "#3"]);
    expect(labelsIn(live)).toEqual(["#3", "scout"]);
  });
});

describe("the instructions in the inspector", () => {
  const rows = (name: string, count: number) =>
    Array.from({ length: count }, (_, index) => `${name}-${index + 1}`).join("\n");
  const firstTask = taskView({ id: "1", task: rows("rule", 30), output: rows("note", 60) });

  function inspect() {
    const secondTask = taskView({ id: "2", task: rows("check", 30), output: rows("line", 60) });
    const { inspector, press } = inspectTasks([firstTask, secondTask], { height: 14, width: 80 });
    return {
      inspector,
      press: (...keys: string[]) => press(...keys).match(/^(rule|note|check|line)-\d+$/gm) ?? [],
    };
  }

  it.each(["p", "P"])("give way to the output where it was left once %s hides them", (key) => {
    const { press } = inspect();
    const left = press(KEYS.pageUp, KEYS.pageUp);

    expect(press(key)[0]).toBe("rule-1");
    press(KEYS.pageDown, KEYS.pageDown);

    expect(press(key)).toEqual(left);
  });

  it("stay where they are while output arrives, which is followed again once they are hidden", () => {
    const { inspector, press } = inspect();
    const end = press("p", ...Array<string>(20).fill(KEYS.pageDown));
    expect(end).toContain("rule-30");

    inspector.update({ ...firstTask, output: rows("note", 90) });

    expect(press()).toEqual(end);
    expect(press("p")).toContain("note-90");
  });

  it("are shown for each task on its own, and keep their position while another task is selected", () => {
    const { press } = inspect();
    const first = press("p", KEYS.pageDown);

    expect(press(KEYS.left)).toContain("line-60");
    expect(press("p")[0]).toBe("check-1");
    expect(press(KEYS.right)).toEqual(first);
  });
});

it("a title that is too long for the header of the inspector can be read by scrolling up", () => {
  const title = `${"Rounding of invoices ".repeat(6)}and refunds`;
  const { screen, press } = inspectTasks([taskView({ title, output: "note\n".repeat(60) })], { height: 14, width: 60 });
  expect(screen()).not.toContain("refunds");

  const top = press(...Array<string>(20).fill(KEYS.pageUp));

  expect(top.replace(/\s+/g, " ")).toContain(`Title: ${title}`);
});
