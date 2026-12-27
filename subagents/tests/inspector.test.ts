import { visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import { createInspector } from "../src/inspector.js";
import type { TaskView } from "../src/renderer.js";
import { KEYS, NOW, plain, taskView } from "./support/inspection.js";

function inspect(views: TaskView[], height = 40) {
  const onClose = vi.fn();
  const inspector = createInspector({ now: () => NOW, height, onClose });
  for (const view of views) inspector.update(view);
  return {
    inspector,
    onClose,
    screen: (width = 100) => plain(inspector.render(width)),
    press: (...keys: string[]) => keys.forEach((key) => inspector.handleInput(key)),
  };
}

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
    const { screen, press } = inspect([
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
    expect(text).toContain("running");
    expect(text).toContain("read");
    expect(text).toContain("grep");
    expect(text).toContain("Found two callers");
    expect(text).toMatch(/\b12(\.\d)?s/);
    expect(text).toContain("acme/fast");
    expect(text).toContain("high");
    expect(text).toMatch(/1\.2k|1,234|1234/);
    expect(text).toContain("567");
    expect(text).toMatch(/\$0\.04/);
    press("p");
    expect(screen()).toContain("Review the auth module");
  });

  it("shows why a failed task failed", () => {
    const { screen } = inspect([taskView({ status: "failed", error: "model exploded" })]);

    expect(screen()).toContain("model exploded");
  });

  it("shows the latest update of the selected task", () => {
    const { inspector, screen } = inspect([taskView({ output: "first draft" })]);

    inspector.update(taskView({ status: "completed", output: "final answer" }));

    expect(screen()).toContain("final answer");
    expect(screen()).toContain("completed");
    expect(screen()).not.toContain("first draft");
  });
});

describe("selecting and switching tasks", () => {
  it("selects one of two runs of the same agent without showing the other", () => {
    const { inspector, screen, press } = inspect([authRun, billingRun]);

    inspector.select("run-2");

    const text = screen();
    expect(text).toContain("#run-2");
    expect(text).toContain("BILLING-NOTES");
    expect(text).toContain("find");
    expect(text).not.toContain("AUTH-NOTES");
    expect(text).not.toContain("grep");
    press("p");
    expect(screen()).toContain("Review the billing module");
  });

  it("switches to the next and previous task with the arrow keys", () => {
    const third = taskView({ id: "run-3", task: "Review the search module", output: "SEARCH-NOTES" });
    const { screen, press } = inspect([authRun, billingRun, third]);

    expect(screen()).toContain("AUTH-NOTES");
    press(KEYS.right);
    expect(screen()).toContain("BILLING-NOTES");
    press(KEYS.right);
    expect(screen()).toContain("SEARCH-NOTES");
    press(KEYS.left);
    expect(screen()).toContain("BILLING-NOTES");
    expect(screen()).not.toContain("SEARCH-NOTES");
  });

  it("keeps updates of another task out of the selected view and shows them once selected", () => {
    const { inspector, screen, press } = inspect([authRun, billingRun]);
    press(KEYS.right);

    inspector.update({ ...authRun, output: "AUTH-NEWER" });

    expect(screen()).toContain("BILLING-NOTES");
    expect(screen()).not.toContain("AUTH-NEWER");
    press(KEYS.left);
    expect(screen()).toContain("AUTH-NEWER");
    expect(screen()).not.toContain("BILLING-NOTES");
  });
});

describe("scrolling", () => {
  const longOutput = taskView({ output: rows(100).join("\n") });

  it.each([
    ["arrow keys", KEYS.up, KEYS.down],
    ["page keys", KEYS.pageUp, KEYS.pageDown],
  ])("reaches the first and last output rows with the %s", (_name, back, forward) => {
    const { screen, press } = inspect([longOutput], 12);

    press(...Array<string>(300).fill(back));
    expect(screen(80)).toContain("row-001");
    expect(screen(80)).not.toContain("row-100");

    press(...Array<string>(300).fill(forward));
    expect(screen(80)).toContain("row-100");
    expect(screen(80)).not.toContain("row-001");
  });

  it("stays put when asked to scroll past either end", () => {
    const { screen, press } = inspect([longOutput], 12);

    press(...Array<string>(300).fill(KEYS.up));
    const top = screen(80);
    press(KEYS.up, KEYS.pageUp);
    expect(screen(80)).toBe(top);

    press(...Array<string>(300).fill(KEYS.down));
    const bottom = screen(80);
    press(KEYS.down, KEYS.pageDown);
    expect(screen(80)).toBe(bottom);
  });

  it("scrolls the output of the selected task only", () => {
    const { screen, press } = inspect([longOutput, taskView({ id: "run-2", output: "SHORT-NOTES" })], 12);

    press(KEYS.right, KEYS.up, KEYS.up);

    expect(screen(80)).toContain("SHORT-NOTES");
  });
});

describe("bounded view", () => {
  it("fits every frame within the height and width it was given", () => {
    const huge = `${"wide ".repeat(5000)}\n${rows(100_000).join("\n")}`;
    const { inspector, press } = inspect([taskView({ output: huge, task: "t ".repeat(500) })], 15);

    for (const width of [30, 80]) {
      for (const keys of [[], [KEYS.up, KEYS.up], [KEYS.pageDown]]) {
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
    const { inspector, onClose, screen, press } = inspect([authRun, billingRun]);
    const before = screen();

    press(KEYS.escape);

    expect(onClose).toHaveBeenCalledOnce();
    expect(screen()).toBe(before);
    expect(inspector.render(100).length).toBeGreaterThan(0);
  });

  it.each(["c", "\x7f", "hello"])("ignores %j instead of steering a task", (typed) => {
    const { onClose, screen, press } = inspect([authRun, billingRun]);
    const before = screen();

    press(typed);

    expect(onClose).not.toHaveBeenCalled();
    expect(screen()).toBe(before);
  });
});
