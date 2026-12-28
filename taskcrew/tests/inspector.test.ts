import { visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import { inspectTasks } from "./support/activity.js";
import { KEYS, NOW, taskView } from "./support/inspection.js";

const authRun = taskView({
  id: "run-1",
  task: "Review the auth module",
  output: "AUTH-NOTES",
  tools: [{ name: "grep", state: "running" }],
});
const billingRun = taskView({
  id: "run-2",
  task: "Review the billing module",
  output: "BILLING-NOTES",
  tools: [{ name: "find", state: "running" }],
});
const rows = (count: number) =>
  Array.from({ length: count }, (_, index) => `row-${String(index + 1).padStart(3, "0")}`);

describe("inspector contents", () => {
  it("shows the task, status, tool activity, output, elapsed time, model, thinking level and usage of the selected task", () => {
    const { screen, press } = inspectTasks([
      taskView({
        task: "Review the auth module",
        status: "running",
        startedAt: NOW - 12_000,
        model: "acme/fast",
        thinkingLevel: "high",
        usage: { input: 1234, output: 567, cacheRead: 0, cacheWrite: 0, cost: 0.0421, turns: 1 },
        tools: [
          { name: "read", state: "done" },
          { name: "grep", state: "running" },
        ],
        output: "Found two callers",
      }),
    ]);

    const text = screen();

    expect(text).toContain("scout");
    expect(text).toContain("Running");
    expect(text).toContain("read");
    expect(text).toContain("grep");
    expect(text).toContain("Found two callers");
    expect(text).toMatch(/\b12(\.\d)?s/);
    expect(text).toContain("acme/fast");
    expect(text).toContain("high");
    expect(text).toMatch(/1\.2k|1,234|1234/);
    expect(text).toContain("567");
    expect(text).toMatch(/\$0\.04/);
    expect(press("p")).toContain("Review the auth module");
  });

  it("shows why a failed task failed", () => {
    const { screen } = inspectTasks([taskView({ status: "failed", error: "model exploded" })]);

    expect(screen()).toContain("model exploded");
  });

  it("shows the latest update of the selected task", () => {
    const { inspector, screen } = inspectTasks([taskView({ output: "first draft" })]);

    inspector.update(taskView({ status: "completed", output: "final answer" }));

    expect(screen()).toContain("final answer");
    expect(screen()).toContain("Completed");
    expect(screen()).not.toContain("first draft");
  });
});

describe("selecting and switching tasks", () => {
  it("selects one of two runs of the same agent without showing the other", () => {
    const { inspector, screen, press } = inspectTasks([authRun, billingRun]);

    inspector.select("run-2");

    const text = screen();
    expect(text).toContain("#run-2");
    expect(text).toContain("BILLING-NOTES");
    expect(text).toContain("find");
    expect(text).not.toContain("AUTH-NOTES");
    expect(text).not.toContain("grep");
    expect(press("p")).toContain("Review the billing module");
  });

  it("switches to newer tasks with the left arrow and to older ones with the right arrow", () => {
    const third = taskView({ id: "run-3", task: "Review the search module", output: "SEARCH-NOTES" });
    const { screen, press } = inspectTasks([authRun, billingRun, third]);

    expect(screen()).toContain("AUTH-NOTES");
    expect(press(KEYS.left)).toContain("BILLING-NOTES");
    expect(press(KEYS.left)).toContain("SEARCH-NOTES");
    expect(press(KEYS.right)).toContain("BILLING-NOTES");
    expect(screen()).not.toContain("SEARCH-NOTES");
  });

  it("keeps updates of another task out of the selected view and shows them once selected", () => {
    const { inspector, screen, press } = inspectTasks([authRun, billingRun]);
    press(KEYS.left);

    inspector.update({ ...authRun, output: "AUTH-NEWER" });

    expect(screen()).toContain("BILLING-NOTES");
    expect(screen()).not.toContain("AUTH-NEWER");
    press(KEYS.right);
    expect(screen()).toContain("AUTH-NEWER");
    expect(screen()).not.toContain("BILLING-NOTES");
  });
});

describe("scrolling", () => {
  const longOutput = taskView({ output: rows(100).join("\n") });
  const small = { height: 12, width: 80 };
  const toStart = Array<string>(300).fill(KEYS.pageUp);
  const toEnd = Array<string>(300).fill(KEYS.pageDown);

  it("reaches the first and last output rows with the page keys", () => {
    const { press } = inspectTasks([longOutput], small);

    const start = press(...toStart);
    expect(start).toContain("row-001");
    expect(start).not.toContain("row-100");

    const end = press(...toEnd);
    expect(end).toContain("row-100");
    expect(end).not.toContain("row-001");
  });

  it("stays put when asked to scroll past either end", () => {
    const { press } = inspectTasks([longOutput], small);

    const start = press(...toStart);
    expect(press(KEYS.pageUp)).toBe(start);

    const end = press(...toEnd);
    expect(press(KEYS.pageDown)).toBe(end);
  });

  it("scrolls the output of the selected task only", () => {
    const { press } = inspectTasks([longOutput, taskView({ id: "run-2", output: "SHORT-NOTES" })], small);

    expect(press(KEYS.left, KEYS.pageUp, KEYS.pageUp)).toContain("SHORT-NOTES");
    expect(press(KEYS.right)).toContain("row-100");
  });
});

describe("bounded view", () => {
  it("fits every frame within the height and width it was given", () => {
    const huge = `${"wide ".repeat(5000)}\n${rows(100_000).join("\n")}`;
    const { inspector, press } = inspectTasks([taskView({ output: huge, task: "t ".repeat(500) })], { height: 15 });

    for (const width of [30, 80]) {
      for (const keys of [[], [KEYS.up, KEYS.pageUp], [KEYS.pageDown]]) {
        press(...keys);
        const lines = inspector.render(width);
        expect(lines.length).toBeLessThanOrEqual(15);
        for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
      }
    }
  });
});

describe("read-only controls", () => {
  it("closes on Escape without touching any task", () => {
    const { inspector, onClose, screen, press } = inspectTasks([authRun, billingRun]);
    const before = screen();

    press(KEYS.escape);

    expect(onClose).toHaveBeenCalledOnce();
    expect(screen()).toBe(before);
    expect(inspector.render(100).length).toBeGreaterThan(0);
  });

  it.each(["c", "\x7f", "hello"])("ignores %j instead of steering a task", (typed) => {
    const { onClose, screen, press } = inspectTasks([authRun, billingRun]);
    const before = screen();

    press(typed);

    expect(onClose).not.toHaveBeenCalled();
    expect(screen()).toBe(before);
  });
});
