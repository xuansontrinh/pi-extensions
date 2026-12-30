import { visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import type { TaskStatus, TaskView } from "../src/renderer.js";
import { taskSurfaces } from "./support/activity.js";
import { NOW, taskView } from "./support/inspection.js";
import { boardRows, headerOf, taskBlocks } from "./support/layout.js";

const review = taskView({
  id: "1",
  agent: "reviewer",
  title: "Review controller logic",
  startedAt: NOW - 100_000,
  tools: [{ name: "read", state: "running", label: "Read settings.ts" }],
  toolCount: 6,
});
const failure = { ...review, id: "2", title: "Invoice rounding", status: "failed" as const, endedAt: NOW - 35_000 };
const search = taskView({
  id: "3",
  title: "Find dead links",
  startedAt: NOW - 9_000,
  tools: [{ name: "grep", state: "running" }],
  toolCount: 29,
});

const withStatus = (status: TaskStatus, count: number) =>
  Array.from({ length: count }, (_, index) => taskView({ id: `${status}-${index}`, status }));
const mixed = [
  ...withStatus("running", 4),
  ...withStatus("failed", 1),
  ...withStatus("queued", 1),
  ...withStatus("completed", 12),
  ...withStatus("cancelled", 1),
];

const widths = Array.from({ length: 111 }, (_, index) => 130 - index);

describe.each(Object.entries(taskSurfaces))("the tasks on the %s", (surface, show) => {
  function blocksOf(views: TaskView[], size: Parameters<typeof show>[1]) {
    const blocks = taskBlocks(show(views, size));
    expect(blocks).not.toEqual([]);
    return blocks;
  }
  const rowIn = (blocks: string[][], { title }: TaskView) => blocks.find(([row]) => row!.includes(title!))![0]!;

  it("align the number, status, crew identity, activity, calls and time", () => {
    const blocks = blocksOf([review, search], { width: 110 });
    const columns = [
      [
        review,
        ["#1", "▶ Running", "Crew reviewer — Review controller logic", "▶ Read settings.ts", "6 calls", "1m 40s"],
      ],
      [search, ["#3", "▶ Running", "Crew scout — Find dead links", "▶ grep", "29 calls", "9s"]],
    ] as const;

    const [first, second] = columns.map(([view, texts]) => {
      const row = rowIn(blocks, view);
      const starts = texts.map((text) => row.indexOf(text));
      expect(starts).not.toContain(-1);
      expect(starts).toEqual(starts.toSorted((a, b) => a - b));
      const ends = texts.map((text, index) => starts[index]! + text.length);
      return [...starts.slice(0, 4), ...ends.slice(4)];
    });
    expect(first).toEqual(second);
    expect(first!.at(-1)).toBeGreaterThanOrEqual(109);
  });

  it("keep the crew identity as the activity and calls move onto a second row", () => {
    const layouts = widths
      .filter((width) => width >= 40)
      .map((width) => {
        const block = blocksOf([review], { width })[0]!;
        expect(block[0]).toContain(width >= 60 ? "Crew reviewer — Review" : "Crew re");
        expect(block.at(-1)).toMatch(/▶ Read settings.*6 calls/);
        return block.length;
      });

    expect(layouts.filter((layout, index) => layout !== layouts[index - 1])).toEqual([1, 2]);
  });

  it.each([40, 60])("have the time above the calls in %i columns", (width) => {
    const [row, second, ...others] = blocksOf([review], { width })[0]!;

    expect(row).toMatch(
      width === 40 ? /#1 +▶ Running +Crew re\w*… — R… +1m 40s$/ : /#1 +▶ Running +Crew reviewer — Review c.* 1m 40s$/,
    );
    expect(second).toMatch(/^ *▶ Read settings\.ts +6 calls$/);
    expect(visibleWidth(row!)).toBe(visibleWidth(second!));
    expect(others).toEqual([]);
  });

  it("take one row each in a short terminal that is narrow, and are no fewer than with two rows", () => {
    const six = Array.from({ length: 6 }, (_, index) => ({ ...review, id: `${index + 1}`, title: `${index} checks` }));
    const heights = surface === "board" ? { short: 7, tall: 30 } : { short: 10, tall: 30 };

    const short = blocksOf(six, { width: 40, rows: heights.short });
    const tall = blocksOf(six, { width: 40, rows: heights.tall });

    expect(new Set(short.map((block) => block.length))).toEqual(new Set([1]));
    for (const [row] of short) expect(row).toMatch(/#\d +▶ Running +Crew re\w*… — \d… +1m 40s$/);
    expect(short).toHaveLength(six.length);
    expect(tall.map((block) => block.length)).toEqual(Array(6).fill(2));
  });

  it.each([60, 62, 64, 70])("prioritize identity and time in a single narrow row at %i columns", (width) => {
    const tools = [{ name: "read", state: "running" as const, label: "Read a.ts" }];
    const views = ["Fix auth", "Docs"].map((title, index) => ({ ...review, id: `${index + 1}`, title, tools }));

    expect(blocksOf(views, { width, rows: surface === "board" ? 3 : 8 })).toEqual([
      [expect.stringMatching(/#2 +▶ Running +Crew reviewer — Docs +1m 40s$/)],
      [expect.stringMatching(/#1 +▶ Running +Crew reviewer — Fix auth +1m 40s$/)],
    ]);
  });

  it("keep background markers and elapsed time when even the kind label must be cut", () => {
    const command = taskView({ id: "2", kind: "shell", agent: "", task: "npm test", startedAt: NOW - 100_000 });
    const views = [review, command].map((view) => ({ ...view, mode: "background" as const }));
    const blocks = blocksOf(views, { width: 20 });

    expect(blocks).toHaveLength(2);
    for (const [row] of blocks) expect(row).toMatch(/#[12] +▶ BG .* 1m 40s$/);
  });

  it("fit the width at every size", () => {
    for (const width of widths) {
      for (const rows of [6, 10, 30]) {
        for (const row of show([review, failure, search, ...mixed], { width, rows })) {
          expect(visibleWidth(row)).toBeLessThanOrEqual(width);
        }
      }
    }
  });

  it("leave the model, thinking level, token usage and cost to the inspector", () => {
    const usage = { input: 1234, output: 567, cacheRead: 0, cacheWrite: 0, cost: 0.0421, turns: 1 };
    const detailed = { ...review, model: "acme/fast", thinkingLevel: "high" as const, usage };

    for (const width of [40, 100, 200]) {
      expect(blocksOf([detailed], { width }).flat().join("\n")).not.toMatch(/acme|high|thinking|1\.2k|567|\$/);
    }
  });

  it("do not say who cancelled them if that is not known", () => {
    const cancelled = { ...review, status: "cancelled" as const, endedAt: NOW, tools: [] };

    const [block] = blocksOf([cancelled], { width: 110 });

    expect(block![0]).toContain("⊘ Cancelled");
    expect(block![0]).not.toMatch(/\buser\b/i);
  });
});

describe("the board in a narrow terminal", () => {
  it.each([20, 24, 30, 40, 64, 79, 80, 100])("shows the elapsed time and calls of each task in %i columns", (width) => {
    const [running, failed] = taskBlocks(boardRows([review, failure], { width })).map((rows) => rows.join("\n"));

    expect(running).toMatch(/^#1 ▶.* 1m 40s/);
    expect(running).toMatch(/\b6 calls/);
    expect(failed).toMatch(/^#2 ✗.* 1m 5s/);
    expect(failed).toMatch(/\b6 calls/);
  });

  it.each([20, 30, 40, 64])("counts the tasks of every status within %i columns", (width) => {
    for (const rows of [2, 10]) {
      const header = headerOf(boardRows(mixed, { width, rows }));

      expect(visibleWidth(header)).toBeLessThanOrEqual(width);
      for (const count of [/▶4|4 running/, /✗1|1 failed/, /○1|1 queued/, /✓12|12 completed/, /⊘1|1 cancelled/]) {
        expect(header).toMatch(count);
      }
    }
  });

  it("names the statuses in words as long as they fit, and keeps the command next to their symbols", () => {
    const headerAt = (width: number) => headerOf(boardRows(mixed, { width }));

    expect(headerAt(100)).toContain("4 running · 1 failed · 1 queued · 12 completed · 1 cancelled");
    expect(headerAt(64)).toMatch(/^TASKCREW\b.*▶4 ✗1 ○1 ✓12 ⊘1.*\/taskcrew\b/);
    expect(headerAt(40)).toMatch(/▶4 ✗1 ○1 ✓12 ⊘1.*\/taskcrew|\/taskcrew.*▶4 ✗1 ○1 ✓12 ⊘1/);
  });

  it("tells tasks with similar titles apart at every width, whatever they do", () => {
    const titles = ["Review API", "Review API docs", "Review API document types", "Review billing"];
    const views = titles.map((title, index) => ({ ...review, id: `${index + 1}`, title }));

    for (let width = 20; width <= 120; width++) {
      const rows = views.map((view) => {
        const others = views.map((other) => (other === view ? view : { ...other, status: "completed" as const }));
        return taskBlocks(boardRows(others, { width }))[0]!.join("\n");
      });
      expect(new Set(rows).size).toBe(titles.length);
    }
  });
});
