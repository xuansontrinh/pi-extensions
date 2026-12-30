import { describe, expect, it, vi } from "vitest";
import { dispatchRuns, inspectFirstTask, progressWhileRunning, toolEnd, toolStart } from "./support/activity.js";
import { failed, globalAgentsDir, writeAgent } from "./support/delegation.js";
import {
  answerTo,
  onlyGroup,
  openPi,
  openPiRunning,
  openSavedPi,
  rowsOf,
  scout,
  SMALL,
  tasks,
  type Pi,
} from "./support/display.js";
import { KEYS, scoutHome } from "./support/inspection.js";
import { statusIn } from "./support/outcomes.js";
import { writeFileIn } from "./support/temp-dir.js";

vi.mock("../src/runner.js");

const TOOLS = ["grep", "find", "bash", "fetch"];

describe("live progress", { timeout: 20_000 }, () => {
  it("is drawn near the editor while the labels in the conversation stay as they are", async () => {
    const pi = await openPiRunning([scout("Review auth"), scout("Review billing")]);
    dispatchRuns(pi);
    await pi.report("Review auth", "fetch");
    const before = await pi.panes();
    await pi.report("Review auth", "find");
    const after = await pi.panes();

    expect(before.conversation).toMatch(/Dispatched crew member scout #1/);
    expect(before.conversation).not.toMatch(/running|fetch/);
    expect(after.conversation.startsWith(before.conversation)).toBe(true);
    expect(rowsOf("Review auth", before.live)).toMatch(/(running|▶)[^]*fetch/);
    expect(rowsOf("Review auth", after.live)).toMatch(/(running|▶)[^]*find/);
    expect(after.live).not.toContain("fetch");
    expect(statusIn(rowsOf("Review billing", after.live))).toBe("running");
  });

  const readLogin = [toolStart("a", "read", { path: "/work/login.ts" }), toolEnd("a", "read", "The login code.")];

  it("names what each task did last until its next call, on the board and in the open list", async () => {
    const pi = await openPiRunning([scout("Review auth"), scout("Review billing")], {
      size: { columns: 120, rows: 30 },
    });
    dispatchRuns(pi);
    const [auth, billing] = pi.runs.map(({ options }) => options.onProgress!);
    const failedTests = [toolStart("a", "bash", { command: "npm test" }), toolEnd("a", "bash", "1 failed", true)];

    auth!(await progressWhileRunning(...readLogin));
    billing!(await progressWhileRunning(...failedTests));
    const { live } = await pi.panes();
    expect(rowsOf("Review auth", live)).toMatch(/▶ Running .* ✓ Read login\.ts /);
    expect(rowsOf("Review billing", live)).toMatch(/▶ Running .* ✗ Run tests /);

    pi.command("/taskcrew");
    await pi.settle();
    expect(pi.screen()).toMatch(/#1 +▶ Running .* ✓ Read login\.ts /);
    expect(pi.screen()).toMatch(/#2 +▶ Running .* ✗ Run tests /);
    auth!(await progressWhileRunning(...readLogin, toolStart("b", "grep")));
    await pi.settle();
    expect(pi.screen()).toMatch(/#1 +▶ Running .* ▶ grep /);
    await pi.finish("Review auth");
    expect(pi.screen()).toMatch(/#1 +✓ Completed .* Finished /);
  });

  it("tells neither the parent nor its session what a task did last", async () => {
    const updates: unknown[] = [];
    const { pi, sessionManager } = await openSavedPi({
      extensions: [
        (api) => {
          api.on("tool_execution_update", ({ partialResult }) => void updates.push(partialResult));
        },
      ],
    });
    await pi.delegate([scout("Review auth")]);

    pi.runs[0]!.options.onProgress!(await progressWhileRunning(...readLogin));
    expect((await pi.panes()).live).toContain("✓ Read login.ts");
    expect(updates.at(-1)).toMatchObject({
      content: [{ text: expect.stringMatching(/^▶ scout running #1 · \d+s · 1 call · thinking high · acme\/fast$/) }],
    });
    await pi.finish("Review auth");
    await pi.parentReplied();

    const told = JSON.stringify([updates, sessionManager.getEntries(), pi.contexts]);
    expect(told).toContain(answerTo("Review auth"));
    expect(told).not.toMatch(/login/);
  });

  it("follows each call from queued to running to finished", async () => {
    const home = await scoutHome();
    await writeFileIn(home.agentDir, "taskcrew/settings.json", JSON.stringify({ maxConcurrency: 1 }));
    const pi = await openPi(home);
    await pi.delegate([scout("Review auth"), scout("Review billing")], 1);
    dispatchRuns(pi);
    const first = await pi.panes();
    await pi.finish("Review auth");
    dispatchRuns(pi);
    const second = await pi.panes();

    await pi.finish("Review billing");
    await pi.parentReplied();
    const group = await onlyGroup(pi);

    const statuses = (text: string) => ["Review auth", "Review billing"].map((task) => statusIn(rowsOf(task, text)));
    expect(statuses(first.live)).toEqual(["running", "queued"]);
    const [auth, billing] = statuses(second.live);
    expect(["completed", undefined]).toContain(auth);
    expect(billing).toBe("running");
    expect(statuses(group)).toEqual(["completed", "completed"]);
  });

  it("keeps each tool with its own task as a batch of four loses activity rows", async () => {
    const active = new Map(tasks.map((task, index) => [task, TOOLS[index]!]));
    const pi = await openPiRunning([{ tasks: tasks.map(scout) }], { started: 4 });
    dispatchRuns(pi);
    for (const [task, tool] of active) await pi.report(task, tool);

    for (const idle of ["Review billing", "Review auth", "Review docs", "Review cache"]) {
      const { live } = await pi.panes();
      for (const task of tasks) {
        const rows = rowsOf(task, live);
        expect(statusIn(rows)).toBe("running");
        expect(TOOLS.filter((tool) => rows.includes(tool))).toEqual(active.has(task) ? [active.get(task)] : []);
      }
      active.delete(idle);
      await pi.report(idle);
    }
  });

  it("shortens long agent names before the task, status or tool of a row, and leaves them whole to inspect", async () => {
    const agent = "authentication-and-authorization-reviewer";
    const home = await scoutHome();
    await writeAgent(globalAgentsDir(home), agent);
    const pi = await openPi(home, { size: { ...SMALL, rows: 30 } });
    await pi.delegate([{ tasks: tasks.map((task) => ({ agent, task })) }], 4);
    dispatchRuns(pi);
    for (const [index, task] of tasks.entries()) await pi.report(task, TOOLS[index]);

    const { live } = await pi.panes();
    for (const [index, task] of tasks.entries()) {
      const rows = rowsOf(task, live);
      expect(statusIn(rows)).toBe("running");
      expect(TOOLS.filter((tool) => rows.includes(tool))).toEqual([TOOLS[index]]);
    }
    await inspectFirstTask(pi);
    expect(pi.screen().replace(/\s+/g, "")).toContain(agent);
  });

  it.each<[string, (pi: Pi) => unknown, string]>([
    ["completes", (pi) => pi.finish("Review auth"), answerTo("Review auth")],
    ["fails", (pi) => pi.finish("Review auth", failed("Model overloaded")), "Model overloaded"],
    ["is cancelled by the user", (pi) => pi.press(KEYS.escape), "cancelled"],
  ])("disappears when the work %s, leaving only the final result", async (_outcome, end, result) => {
    const pi = await openPiRunning([scout("Review auth")]);
    await pi.report("Review auth", "fetch");
    expect((await pi.panes()).live).toContain("fetch");

    await end(pi);
    await pi.parentReplied();
    const { conversation, live } = await pi.panes();

    expect(live).not.toContain("scout");
    expect(conversation).not.toMatch(/running|fetch/);
    expect(conversation).toContain(result);
  });
});
