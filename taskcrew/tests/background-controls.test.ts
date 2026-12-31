import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fauxToolCall } from "@earendil-works/pi-ai";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { ENTER } from "./support/activity.js";
import {
  completed,
  globalAgentsDir,
  holdRuns,
  startedTasks,
  waitForStartedTasks,
  writeAgent,
  writeProjectAgent,
} from "./support/delegation.js";
import { gate, scout } from "./support/display.js";
import { KEYS } from "./support/inspection.js";
import { suiteTimeout } from "./support/ownership.js";
import { patient } from "./support/readiness.js";
import {
  approvalDialog,
  expectReceipt,
  heldCommand,
  managedCommands,
  shellHome,
  shellSession,
} from "./support/shell-session.js";
import { within } from "./support/task-lifecycle.js";
import { withPendingWork } from "./support/temp-dir.js";

vi.mock("../src/runner.js");

const ALT_DOWN = "\x1b[1;3B";
const first = "Review cart";
const second = "Review totals";
const batch = { tasks: [first, second].map(scout) };
const selectedTask = (screen: string) => /^ *[›❯] +(#\d+)\b/m.exec(screen)?.[1];

async function crewPi(subagentExecution: "background" | "foreground" = "background") {
  const home = await shellHome({ subagentExecution });
  await writeAgent(globalAgentsDir(home), "scout");
  return shellSession(home);
}

it.each(["crew trust", "Pi extension decision", "unrelated tool"] as const)(
  "moves eligible crew and command calls with Alt+Down and reports a remaining %s blocker",
  suiteTimeout,
  async (blocker) => {
    const home = await shellHome({ ...managedCommands, subagentExecution: "foreground" });
    await writeAgent(globalAgentsDir(home), "scout");
    if (blocker === "crew trust") await writeProjectAgent(home, "local");
    const pending = gate();
    const decision = gate();
    const waitForDecision = async () => {
      pending.open();
      await decision.opened;
    };
    const confirm = vi.fn(async () => {
      await waitForDecision();
      return false;
    });
    const otherTool: ExtensionFactory = (api) => {
      api.registerTool({
        name: "wait_for_report",
        label: "Wait for report",
        description: "Wait for an external report.",
        parameters: { type: "object" },
        async execute(_id, _input, _signal, _update, ctx) {
          if (blocker === "Pi extension decision") {
            if (!(await ctx.ui.confirm("Read report?", "Project approval required."))) {
              throw new Error("Denied by project policy");
            }
          } else {
            await waitForDecision();
          }
          return { content: [{ type: "text", text: "Report received." }], details: {} };
        },
      });
    };
    const pi = await shellSession(home, { after: [approvalDialog(confirm), otherTool] });
    const runs = holdRuns();
    const work = heldCommand(home.cwd, "moving", "fs.writeFileSync('running', 'ready');");
    expect(pi.session.getActiveToolNames()).toContain("taskcrew_command");
    const blockedCall =
      blocker === "crew trust"
        ? fauxToolCall("subagent", { agent: "local", task: second }, { id: "blocker" })
        : fauxToolCall("wait_for_report", {}, { id: "blocker" });
    await withPendingWork(async (track) => {
      const turn = track(
        pi.prompt(
          fauxToolCall("subagent", scout(first), { id: "crew" }),
          fauxToolCall("taskcrew_command", { command: work.command }, { id: "work" }),
          blockedCall,
        ),
        async () => {
          decision.open();
          await work.release();
          for (const run of runs.filter(({ finished }) => !finished)) run.finish(completed("Review finished."));
          await pi.session.abort();
        },
      );
      await waitForStartedTasks(runs, 1);
      runs[0]!.options.onStart?.();
      await within(Promise.race([pending.opened, turn]), "the remaining blocker");
      await vi.waitFor(async () => expect(await readFile(join(home.cwd, "running"), "utf8")).toBe("ready"), patient);
      expect(confirm).toHaveBeenCalledTimes(blocker === "unrelated tool" ? 0 : 1);

      pi.press(ALT_DOWN);

      const receipts = await Promise.all([pi.result("crew"), pi.result("work")]);
      const numbers = receipts.map((receipt) => expectReceipt(receipt));
      expect(new Set(numbers).size).toBe(2);
      const blocking =
        blocker === "unrelated tool"
          ? /(?:still waiting|remains?)[^\n]*(?:another tool|other tools?)/i
          : /(?:still waiting|remains?)[^\n]*(?:approval|decision|another tool)|\d+[^\n]*awaiting approval/i;
      await vi.waitFor(() => expect(pi.screen()).toMatch(blocking), patient);
      expect(pi.results.some(({ toolCallId }) => toolCallId === "blocker")).toBe(false);
      expect(startedTasks(runs)).toEqual([first]);
      expect(runs[0]!.options.signal?.aborted).toBe(false);
      expect(pi.lifecycle.inspect(numbers[1]!)).toMatchObject({ status: "running", mode: "background" });

      decision.open();
      expect(await pi.result("blocker")).toMatchObject({ isError: blocker !== "unrelated tool" });
      await within(turn, "the parent turn after the blocker resolves");
    });
  },
);

it.each(["list", "inspector"] as const)(
  "shows batch scope for B and cancels just the confirmed member from the %s",
  suiteTimeout,
  async (surface) => {
    const pi = await crewPi("foreground");
    const runs = holdRuns();
    await withPendingWork(async (track) => {
      const turn = track(pi.prompt(fauxToolCall("subagent", batch, { id: "batch" })), () => pi.session.abort());
      await waitForStartedTasks(runs, 2);
      for (const run of runs) run.options.onStart?.();
      track(pi.session.prompt("/taskcrew"), pi.close);
      await vi.waitFor(() => expect(pi.screen()).toMatch(/\bCurrent run · 2\b/));
      await vi.waitFor(() => expect(selectedTask(pi.screen())).toBe("#2"));
      expect(pi.screen()).toMatch(/\bB\b[^\n]*Background batch \(2\)/i);
      pi.press(KEYS.down);
      await vi.waitFor(() => expect(selectedTask(pi.screen())).toBe("#1"));
      if (surface === "inspector") {
        pi.press(ENTER);
        await vi.waitFor(() => expect(pi.screen()).toMatch(/Task (?:\d+ of \d+ · )?#1\b/));
        expect(pi.screen()).toMatch(/\bB\b[^\n]*Background batch \(2\)/i);
      }
      pi.press("b");

      const result = await pi.result("batch");
      expect(result.isError).toBe(false);
      expect(JSON.parse(result.text)).toEqual({
        background: true,
        tasks: [
          { number: 1, status: "running" },
          { number: 2, status: "running" },
        ],
      });
      await within(turn, "the moved batch's caller returning");
      expect(startedTasks(runs)).toEqual([first, second]);
      expect(runs.map(({ options }) => options.signal?.aborted)).toEqual([false, false]);

      for (const key of ["n", KEYS.escape, "y"]) {
        pi.press("x");
        await vi.waitFor(() => expect(pi.screen()).toMatch(/Cancel #1[^\n]*\?/i));
        expect(runs.map(({ options }) => options.signal?.aborted)).toEqual([false, false]);
        pi.press(key);
        await vi.waitFor(() => expect(pi.screen()).not.toMatch(/Cancel #1[^\n]*\?/i));
        if (key !== "y") expect(runs.map(({ options }) => options.signal?.aborted)).toEqual([false, false]);
      }
      await vi.waitFor(() => expect(runs.map(({ options }) => options.signal?.aborted)).toEqual([true, false]));
      runs[1]!.finish(completed("The other member finished."));
    });
  },
);

it(
  "does not cancel another task if the selected member finishes while confirmation is open",
  suiteTimeout,
  async () => {
    const pi = await crewPi();
    const runs = holdRuns();
    await withPendingWork(async (track) => {
      await track(pi.prompt(fauxToolCall("subagent", { ...batch, background: true })), () => pi.session.abort());
      await waitForStartedTasks(runs, 2);
      for (const run of runs) run.options.onStart?.();
      track(pi.session.prompt("/taskcrew"), pi.close);
      await vi.waitFor(() => expect(selectedTask(pi.screen())).toBe("#2"));
      pi.press("x");
      await vi.waitFor(() => expect(pi.screen()).toMatch(/Cancel #2[^\n]*\?/i));
      runs[1]!.finish(completed("Totals already checked."));
      await expect(within(pi.lifecycle.wait(2), "the selected member finishing")).resolves.toMatchObject({
        status: "completed",
      });
      pi.press("y");
      await vi.waitFor(() => expect(pi.screen()).not.toMatch(/Cancel #2[^\n]*\?/i));
      const sibling = /^\s*[›❯] +#1\b[^\n]*Running/m;
      if (!sibling.test(pi.screen())) pi.press(KEYS.down);
      await vi.waitFor(() => expect(pi.screen()).toMatch(sibling));
      expect(runs[0]!.options.signal?.aborted).toBe(false);
    });
  },
);

it("warns that a new session would stop background tasks and lets the user stay", suiteTimeout, async () => {
  const pi = await crewPi();
  const runs = holdRuns();
  await withPendingWork(async (track) => {
    await track(pi.prompt(fauxToolCall("subagent", { ...scout(first), background: true })), () => pi.session.abort());
    await waitForStartedTasks(runs, 1);
    runs[0]!.options.onStart?.();
    const warning = /(?:stop|cancel)[^\n]*background tasks?/i;

    pi.press("/new");
    pi.press(ENTER);
    await vi.waitFor(() => expect(pi.screen()).toMatch(warning));
    pi.press(KEYS.escape);
    await vi.waitFor(() => expect(pi.screen()).not.toMatch(warning));

    expect(runs[0]!.options.signal?.aborted).toBe(false);
    expect(pi.lifecycle.inspect(1)).toMatchObject({ status: "running", mode: "background" });
  });
});
