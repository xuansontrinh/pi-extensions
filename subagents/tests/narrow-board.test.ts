import { visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import { renderLive, type TaskStatus, type TaskView } from "../src/renderer.js";
import { NOW, plain, taskView } from "./support/inspection.js";

const board = (views: TaskView[], width: number, rows = 10) =>
  plain(renderLive(views, { now: NOW, rows, width })).split("\n");

const review = taskView({
  id: "1",
  agent: "reviewer",
  title: "Review controller logic",
  startedAt: NOW - 100_000,
  tools: [{ name: "read", state: "running", label: "Read controller-5.test.ts" }],
  toolCount: 6,
});
const failure = { ...review, id: "2", title: "Invoice rounding", status: "failed" as const, endedAt: NOW - 35_000 };

const withStatus = (status: TaskStatus, count: number) =>
  Array.from({ length: count }, (_, index) => taskView({ id: `${status}-${index}`, status }));
const mixed = [
  ...withStatus("running", 4),
  ...withStatus("failed", 1),
  ...withStatus("queued", 1),
  ...withStatus("completed", 12),
  ...withStatus("cancelled", 1),
];

describe("the board in a narrow terminal", () => {
  it.each([20, 24, 30, 40, 64, 79, 80, 100])("shows the elapsed time and calls of each task in %i columns", (width) => {
    const [, running, failed] = board([review, failure], width).map((row) => row.slice(0, width));

    expect(running).toMatch(/^▶.* 1m 40s (· )?6 calls/);
    expect(failed).toMatch(/^✗.* 1m 5s (· )?6 calls/);
  });

  it("shortens the agent and the title before it gives up the tool", () => {
    const rowAt = (width: number) => board([review], width)[1];

    expect(rowAt(64)).toBe("▶ rev… running (Read controller…) — Review c… · 1m 40s · 6 calls");
    expect(rowAt(40)).toBe("▶ rev… running — Review … 1m 40s 6 calls");
  });

  it.each([20, 30, 40, 64])("counts the tasks of every status within %i columns", (width) => {
    for (const rows of [2, 10]) {
      const header = board(mixed, width, rows)[0]!;

      expect(visibleWidth(header)).toBeLessThanOrEqual(width);
      for (const count of [/▶4|4 running/, /✗1|1 failed/, /○1|1 queued/, /✓12|12 completed/, /⊘1|1 cancelled/]) {
        expect(header).toMatch(count);
      }
    }
  });

  it("names the statuses in words as long as they fit, and keeps the command next to their symbols", () => {
    expect(board(mixed, 100)[0]).toBe("/subagents · 4 running · 1 failed · 1 queued · 12 completed · 1 cancelled");
    expect(board(mixed, 40)[0]).toBe("/subagents · ▶4 ✗1 ○1 ✓12 ⊘1");
  });

  it("tells tasks with similar titles apart at every width, whatever they do", () => {
    const titles = ["Review API", "Review API docs", "Review API document types", "Review billing"];
    const views = titles.map((title, index) => ({ ...review, id: `${index + 1}`, title }));

    for (let width = 20; width <= 120; width++) {
      const rows = views.map((view) => {
        const others = views.map((other) => (other === view ? view : { ...other, status: "completed" as const }));
        return board(others, width)[1]!.slice(0, width);
      });
      expect(new Set(rows).size).toBe(titles.length);
    }
  });
});
