import { describe, expect, it, vi } from "vitest";
import type { RunResult } from "../src/runner.js";
import { completed, failed } from "./support/delegation.js";
import {
  answerTo,
  countsIn,
  expectOneGroup,
  onlyGroup,
  openPiRunning,
  overlappingCalls,
  rowsOf,
  scout,
  sequence,
  shownGroups,
  tasks,
} from "./support/display.js";

vi.mock("../src/runner.js");

const longReply = (topic: string) => [
  `${topic} summary`,
  ...[1, 2, 3, 4].map((detail) => `${topic} detail ${detail} ${"and so on ".repeat(8)}`),
  `${topic} conclusion`,
];

describe("a completion group", { timeout: 20_000 }, () => {
  it("previews the start of each reply, and shows all of it while expanded", async () => {
    const pi = await openPiRunning(overlappingCalls);
    const topics = ["auth", "billing", "cache"];
    for (const topic of topics) await pi.finish(`Review ${topic}`, completed(longReply(topic).join("\n")));
    await pi.parentReplied();
    const parts = topics.flatMap((topic) => ["summary", "detail 3", "conclusion"].map((part) => `${topic} ${part}`));
    const shown = async () => (await shownGroups(pi)).map((group) => sequence(group, parts));

    const previews = topics.map((topic) => `${topic} summary`);
    expect(await shown()).toEqual([previews]);
    await pi.toggleExpansion();
    expect(await shown()).toEqual([parts]);
    await pi.toggleExpansion();
    expect(await shown()).toEqual([previews]);
  });

  it("shows completed, failed and cancelled tasks of a batch and of single calls together", async () => {
    const calls = [{ tasks: tasks.slice(0, 2).map(scout) }, ...tasks.slice(2).map(scout)];
    const pi = await openPiRunning(calls, { started: 4 });
    await pi.finish("Review auth", completed("Tokens expire late"));
    await pi.finish("Review billing", failed("Model overloaded"));
    await pi.finish("Review cache", { ...failed("Stopped early"), status: "cancelled" });
    await pi.finish("Review docs", completed("Links work"));
    await pi.parentReplied();

    for (const _view of ["collapsed", "expanded"]) {
      const group = await onlyGroup(pi);
      expect(countsIn(group)).toContain(4);
      expect(rowsOf("Review auth", group)).toMatch(/(completed|✓)[^]*Tokens expire late/);
      expect(rowsOf("Review billing", group)).toMatch(/(failed|✗)[^]*Model overloaded/);
      expect(rowsOf("Review cache", group)).toMatch(/cancelled|⊘/);
      expect(rowsOf("Review docs", group)).toMatch(/(completed|✓)[^]*Links work/);
      expect(sequence(group, ["Model overloaded"])).toHaveLength(1);
      await pi.toggleExpansion();
    }
  });

  it("is also shown for a single call", async () => {
    const pi = await openPiRunning([scout("Review auth")]);
    await pi.finish("Review auth");
    await pi.parentReplied();

    expect(countsIn(await expectOneGroup(pi, [answerTo("Review auth")]))).toContain(1);
  });

  it("keeps the usage and cost of each task available while expanded, whatever its outcome", async () => {
    const pi = await openPiRunning([{ tasks: overlappingCalls }], { started: 3 });
    const outcomes: RunResult[] = [
      completed("Tokens expire late"),
      failed("Model overloaded"),
      { ...failed("Stopped early"), status: "cancelled" },
    ];
    for (const [index, outcome] of outcomes.entries()) {
      const usage = { ...outcome.usage, input: 1200 + index * 1000, output: 345, cost: 0.11 * (index + 1) };
      await pi.finish(tasks[index]!, { ...outcome, usage });
    }
    await pi.parentReplied();
    await pi.toggleExpansion();

    const group = await onlyGroup(pi);
    expect(rowsOf("Review auth", group)).toMatch(/1\.2k[^]*345[^]*\$0\.11/);
    expect(rowsOf("Review billing", group)).toMatch(/2\.2k[^]*345[^]*\$0\.22/);
    expect(rowsOf("Review cache", group)).toMatch(/3\.2k[^]*345[^]*\$0\.33/);
  });
});
