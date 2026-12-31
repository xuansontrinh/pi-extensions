import { expect, it, vi } from "vitest";
import { DEFAULT_CONFIG } from "../src/config.js";
import { createTaskLifecycle } from "../src/lifecycle.js";
import { createTaskBoard } from "../src/tool.js";
import { emptyUsage, type SubagentConfig } from "../src/types.js";
import {
  callTool,
  completed,
  delegationHome,
  failed,
  globalAgentsDir,
  holdRuns,
  sessionTool,
  startedTasks,
  textOf,
  toolContext,
  type ToolResult,
  waitForStartedTasks,
  writeAgent,
} from "./support/delegation.js";
import { scout } from "./support/display.js";
import { suiteTimeout } from "./support/ownership.js";
import { cancelled, within, type Track } from "./support/task-lifecycle.js";
import { withPendingWork } from "./support/temp-dir.js";

vi.mock("../src/runner.js");

async function crew(subagentExecution: SubagentConfig["subagentExecution"] = "foreground") {
  const home = await delegationHome();
  await writeAgent(globalAgentsDir(home), "scout");
  const lifecycle = createTaskLifecycle({ board: createTaskBoard() });
  const tool = sessionTool(home, { maxConcurrency: 2, subagentExecution }, lifecycle);
  const ctx = toolContext(home.cwd);
  const caller = new AbortController();
  function startBatch(track: Track, params: object) {
    const release = () => lifecycle.shutdown();
    const background = vi.fn((final: Promise<ToolResult>) => track(final, release));
    const response = track(tool.execute("batch", params, caller.signal, undefined, ctx, false, background), release);
    async function final() {
      expect(background).toHaveBeenCalledOnce();
      return within(background.mock.calls[0]![0], "the combined background reply");
    }
    return { response, final };
  }
  return { tool, ctx, lifecycle, caller, startBatch };
}

it("moves a batch as one call without restarting members or freeing a FIFO slot", suiteTimeout, async () => {
  const { tool, ctx, lifecycle, caller, startBatch } = await crew();
  const runs = holdRuns();
  const batch = ["First", "Second", "Third", "Fourth"];

  await withPendingWork(async (track) => {
    const { response, final } = startBatch(track, { tasks: batch.map(scout) });
    await waitForStartedTasks(runs, 2);
    for (const { options } of runs) options.onStart?.();
    runs[1]!.finish(completed("Second finished before move"));
    await waitForStartedTasks(runs, 3);
    runs[2]!.options.onStart?.();
    const foreground = track(callTool(tool, scout("Later foreground"), ctx, caller.signal), () => caller.abort());
    await vi.waitFor(() => expect(lifecycle.board.get("5")).toMatchObject({ status: "queued" }));

    expect(lifecycle.move(1)).toBe(true);
    await vi.waitFor(() => {
      expect(lifecycle.inspect(3)).toMatchObject({ mode: "background", status: "running" });
      expect(lifecycle.inspect(4)).toMatchObject({ mode: "background", status: "queued" });
    });
    expect(JSON.parse(textOf(await within(response, "the moved batch's acknowledgement")))).toEqual({
      background: true,
      tasks: [
        { number: 1, status: "running" },
        { number: 2, status: "completed" },
        { number: 3, status: "running" },
        { number: 4, status: "queued" },
      ],
    });
    tool.configure({ ...DEFAULT_CONFIG, maxConcurrency: 2, subagentExecution: "background" });
    const background = track(callTool(tool, scout("Later background"), ctx, caller.signal), () => caller.abort());
    expect(JSON.parse(textOf(await within(background, "the following background acknowledgement")))).toEqual({
      background: true,
      tasks: [{ number: 6, status: "queued" }],
    });
    expect(startedTasks(runs)).toEqual(batch.slice(0, 3));
    expect(runs.filter(({ finished }) => !finished).map(({ options }) => options.signal?.aborted)).toEqual([
      false,
      false,
    ]);

    for (const [runIndex, reply] of [
      [2, "Third reply"],
      [3, "Fourth reply"],
      [0, "First reply"],
    ] as const) {
      const starts = runs.length;
      runs[runIndex]!.finish(completed(reply));
      await waitForStartedTasks(runs, starts + 1);
    }
    expect(JSON.parse(textOf(await final()))).toEqual([
      { agent: "scout", status: "completed", output: "First reply" },
      { agent: "scout", status: "completed", output: "Second finished before move" },
      { agent: "scout", status: "completed", output: "Third reply" },
      { agent: "scout", status: "completed", output: "Fourth reply" },
    ]);
    expect(startedTasks(runs)).toEqual([...batch, "Later foreground", "Later background"]);
    runs[4]!.finish(completed("Foreground reply"));
    runs[5]!.finish(completed("Background reply"));
    expect(textOf(await foreground)).toBe("Foreground reply");
    await expect(within(lifecycle.wait(6), "the later background reply")).resolves.toMatchObject({
      status: "completed",
      output: "Background reply",
    });
    expect(lifecycle.board.list()).toMatchObject([
      { id: "1", status: "completed", output: "First reply" },
      { id: "2", status: "completed", output: "Second finished before move" },
      { id: "3", status: "completed", output: "Third reply" },
      { id: "4", status: "completed", output: "Fourth reply" },
      { id: "5", status: "completed", output: "Foreground reply" },
      { id: "6", status: "completed", output: "Background reply" },
    ]);
  });
});

it.each([{ mode: "foreground" }, { mode: "background" }] as const)(
  "cancels only the chosen members and keeps ordered $mode batch outcomes",
  suiteTimeout,
  async ({ mode }) => {
    const { lifecycle, startBatch } = await crew(mode);
    const [running, uncertain, queued, sibling] = ["Running", "Unconfirmed cleanup", "Queued", "Keep running"] as const;
    const partial = "Half the reply before cancellation";
    const unconfirmed = {
      ...failed("Could not confirm termination; commands may still be running"),
      partialOutput: "Reply before unconfirmed cleanup",
    };
    const runs = holdRuns(({ task }) => (task === uncertain ? unconfirmed : { ...cancelled, partialOutput: partial }));

    await withPendingWork(async (track) => {
      const { response, final } = startBatch(track, {
        tasks: [running, uncertain, queued, sibling].map(scout),
      });
      if (mode === "background") {
        expect(JSON.parse(textOf(await within(response, "the cancellable batch's acknowledgement")))).toMatchObject({
          background: true,
        });
      }
      await waitForStartedTasks(runs, 2);
      for (const [index, output] of [partial, unconfirmed.partialOutput].entries()) {
        runs[index]!.options.onStart?.();
        runs[index]!.options.onProgress?.({ output, tools: [], usage: emptyUsage });
      }

      lifecycle.cancel(3);
      await expect(within(lifecycle.wait(3), "the queued member's cancellation")).resolves.toMatchObject({
        status: "cancelled",
      });
      expect(startedTasks(runs)).toEqual([running, uncertain]);
      expect(runs.map(({ options }) => options.signal?.aborted)).toEqual([false, false]);

      lifecycle.cancel(1);
      await waitForStartedTasks(runs, 3);
      expect(startedTasks(runs)).toEqual([running, uncertain, sibling]);
      expect(runs.map(({ options }) => options.signal?.aborted)).toEqual([true, false, false]);
      await expect(within(lifecycle.wait(1), "the running member's cancellation")).resolves.toMatchObject({
        status: "cancelled",
        partialOutput: partial,
      });

      lifecycle.cancel(2);
      await expect(within(lifecycle.wait(2), "unconfirmed cleanup result")).resolves.toMatchObject(unconfirmed);
      expect(runs.map(({ options }) => options.signal?.aborted)).toEqual([true, true, false]);
      runs[2]!.finish(completed("Unaffected reply"));

      const combined = mode === "foreground" ? await within(response, "ordered batch results") : await final();
      expect(JSON.parse(textOf(combined))).toMatchObject([
        { agent: "scout", status: "cancelled" },
        { agent: "scout", status: "failed", error: unconfirmed.error },
        { agent: "scout", status: "cancelled" },
        { agent: "scout", status: "completed", output: "Unaffected reply" },
      ]);
      expect(combined.details).toMatchObject({
        tasks: [
          { task: running, status: "cancelled", output: partial },
          { task: uncertain, status: "failed", output: unconfirmed.partialOutput },
          { task: queued, status: "cancelled" },
          { task: sibling, status: "completed" },
        ],
      });
      await expect(within(lifecycle.wait(4), "the uncancelled member's reply")).resolves.toMatchObject({
        status: "completed",
        output: "Unaffected reply",
      });
      expect(lifecycle.board.list()).toMatchObject([
        { id: "1", status: "cancelled", output: partial },
        { id: "2", status: "failed", output: unconfirmed.partialOutput, error: unconfirmed.error },
        { id: "3", status: "cancelled" },
        { id: "4", status: "completed", output: "Unaffected reply" },
      ]);
    });
  },
);
