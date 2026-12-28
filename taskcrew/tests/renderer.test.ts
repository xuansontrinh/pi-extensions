import { describe, expect, it } from "vitest";
import { renderProgress, renderResult, type TaskStatus } from "../src/renderer.js";
import { NOW, plain, taskView } from "./support/inspection.js";

const progress = (...views: ReturnType<typeof taskView>[]) => plain(renderProgress(views, { now: NOW }));

describe("renderProgress", () => {
  it.each<TaskStatus>(["queued", "running", "completed", "failed", "cancelled"])(
    "labels a %s task with its state on the line naming its agent",
    (status) => {
      const lines = progress(taskView({ agent: "alpha", status })).split("\n");

      expect(lines.some((line) => line.includes("alpha") && line.includes(status))).toBe(true);
    },
  );

  it("lists concurrent tasks in input order, each with its own state", () => {
    const statuses: TaskStatus[] = ["completed", "running", "queued", "failed", "cancelled"];
    const agents = ["alpha", "bravo", "charlie", "delta", "echo"];

    const lines = progress(
      ...statuses.map((status, index) => taskView({ id: `t${index}`, agent: agents[index]!, status })),
    ).split("\n");

    const positions = agents.map((agent) => lines.findIndex((line) => line.includes(agent)));
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
    agents.forEach((agent, index) => {
      expect(lines.find((line) => line.includes(agent))).toContain(statuses[index]);
    });
  });

  it("shows the live tool activity of each running task", () => {
    const text = progress(
      taskView({ id: "a", agent: "alpha", tools: [{ name: "grep", state: "running" }] }),
      taskView({ id: "b", agent: "bravo", tools: [{ name: "find", state: "running" }] }),
    );

    expect(text).toContain("grep");
    expect(text).toContain("find");
  });

  it("tells two runs of the same agent apart by their title, without their instructions", () => {
    const text = progress(
      taskView({ id: "a", title: "Token expiry", task: "Review the auth module" }),
      taskView({ id: "b", title: "Invoice rounding", task: "Review the billing module" }),
    );

    expect(text).toMatch(/Token expiry.*\n.*Invoice rounding/);
    expect(text).not.toContain("Review the");
  });

  it("measures the elapsed time of a running task up to now", () => {
    const view = (seconds: number) => taskView({ startedAt: NOW - seconds * 1000 });

    expect(progress(view(12))).toMatch(/\b12(\.\d)?s/);
    expect(progress(view(65))).toMatch(/1m ?5s|1:05/);
  });

  it("does not change the tasks it renders", () => {
    const view = taskView({ output: "partial", tools: [{ name: "grep", state: "running" }], startedAt: NOW - 1000 });
    const before = structuredClone(view);

    progress(view);

    expect(view).toEqual(before);
  });
});

describe("renderResult", () => {
  const finished = taskView({
    status: "completed",
    model: "acme/fast",
    thinkingLevel: "high",
    startedAt: 1_000,
    endedAt: 84_000,
    usage: { input: 1234, output: 567, cacheRead: 0, cacheWrite: 0, cost: 0.0421, turns: 2 },
    output: 'First line\n  {"verdict":"clean"}\n',
  });
  const result = (view = finished, expanded = true) => plain(renderResult([view], { expanded }));

  it("shows the elapsed time, model, thinking level, token usage and cost", () => {
    const text = result();

    expect(text).toMatch(/1m ?23s|1:23|83s/);
    expect(text).toContain("acme/fast");
    expect(text).toContain("high");
    expect(text).toMatch(/1\.2k|1,234|1234/);
    expect(text).toContain("567");
    expect(text).toMatch(/\$0\.04/);
  });

  it("leaves out what is not available instead of printing placeholders", () => {
    const text = result(taskView({ status: "failed", error: "model exploded" }));

    expect(text).toContain("model exploded");
    expect(text).not.toMatch(/undefined|NaN|null|Infinity/);
  });

  it("shows the reply as it is, without altering the task", () => {
    const before = structuredClone(finished);

    const text = result();

    expect(text).toContain("First line");
    expect(text).toContain('{"verdict":"clean"}');
    expect(finished).toEqual(before);
  });

  it("shows every task of a batch", () => {
    const text = plain(
      renderResult([
        taskView({ id: "a", agent: "alpha", status: "completed", model: "acme/fast" }),
        taskView({ id: "b", agent: "bravo", status: "failed", model: "acme/slow", error: "boom" }),
      ]),
    );

    expect(text).toMatch(/alpha[\s\S]*acme\/fast[\s\S]*bravo[\s\S]*acme\/slow/);
    expect(text).toContain("boom");
  });
});
