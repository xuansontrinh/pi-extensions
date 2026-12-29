import { expect, it, vi } from "vitest";
import {
  callTool,
  completed,
  delegationHome,
  failed,
  globalAgentsDir,
  holdRuns,
  managedCrewSession,
  startedTasks,
  textOf,
  waitForStartedTasks,
  writeAgent,
} from "./support/delegation.js";
import { scout } from "./support/display.js";
import { suiteTimeout } from "./support/ownership.js";
import { cancelled, within } from "./support/task-lifecycle.js";
import { withPendingWork } from "./support/temp-dir.js";

vi.mock("../src/runner.js");

async function crew() {
  const home = await delegationHome({ maxConcurrency: 2 });
  await writeAgent(globalAgentsDir(home), "scout");
  return managedCrewSession(home);
}

it("moves a batch as one call without restarting members or freeing a FIFO slot", suiteTimeout, async () => {
  const { tool, ctx, lifecycle } = await crew();
  const runs = holdRuns();
  const batch = ["First", "Second", "Third", "Fourth"];
  const caller = new AbortController();

  await withPendingWork(async (track) => {
    const response = track(callTool(tool, { tasks: batch.map(scout) }, ctx, caller.signal), () => caller.abort());
    await waitForStartedTasks(runs, 2);
    for (const { options } of runs) options.onStart?.();
    runs[1]!.finish(completed("Second finished before move"));
    await waitForStartedTasks(runs, 3);
    runs[2]!.options.onStart?.();
    const foreground = track(callTool(tool, scout("Later foreground"), ctx, caller.signal), () => caller.abort());
    await vi.waitFor(() => expect(lifecycle.board.get("5")).toMatchObject({ status: "queued" }));

    await track(within(Promise.resolve(lifecycle.move(1)), "moving the running batch"), () => caller.abort());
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
    const background = track(
      callTool(tool, { ...scout("Later background"), background: true }, ctx, caller.signal),
      () => caller.abort(),
    );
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

it.each([
  { mode: "foreground", options: {} },
  { mode: "background", options: { background: true } },
])(
  "cancels only the chosen members and keeps ordered $mode batch outcomes",
  suiteTimeout,
  async ({ mode, options }) => {
    const { tool, ctx, lifecycle } = await crew();
    const [running, uncertain, queued, sibling] = ["Running", "Unconfirmed cleanup", "Queued", "Keep running"] as const;
    const partial = "Half the reply before cancellation";
    const unconfirmed = {
      ...failed("Could not confirm termination; commands may still be running"),
      partialOutput: "Reply before unconfirmed cleanup",
    };
    const runs = holdRuns(({ task }) => (task === uncertain ? unconfirmed : { ...cancelled, partialOutput: partial }));
    const caller = new AbortController();

    await withPendingWork(async (track) => {
      const response = track(
        callTool(tool, { ...options, tasks: [running, uncertain, queued, sibling].map(scout) }, ctx, caller.signal),
        () => caller.abort(),
      );
      if (mode === "background") {
        expect(JSON.parse(textOf(await within(response, "the cancellable batch's acknowledgement")))).toMatchObject({
          background: true,
        });
      }
      await waitForStartedTasks(runs, 2);
      for (const [index, output] of [partial, unconfirmed.partialOutput].entries()) {
        runs[index]!.options.onStart?.();
        runs[index]!.options.onProgress?.({ output, tools: [], usage: completed("").usage });
      }

      track(within(Promise.resolve(lifecycle.cancel(3)), "cancelling the queued member"), () => caller.abort());
      await expect(within(lifecycle.wait(3), "the queued member's cancellation")).resolves.toMatchObject({
        status: "cancelled",
      });
      expect(startedTasks(runs)).toEqual([running, uncertain]);
      expect(runs.map(({ options }) => options.signal?.aborted)).toEqual([false, false]);

      track(within(Promise.resolve(lifecycle.cancel(1)), "cancelling the running member"), () => caller.abort());
      await waitForStartedTasks(runs, 3);
      expect(startedTasks(runs)).toEqual([running, uncertain, sibling]);
      expect(runs.map(({ options }) => options.signal?.aborted)).toEqual([true, false, false]);
      await expect(within(lifecycle.wait(1), "the running member's cancellation")).resolves.toMatchObject({
        status: "cancelled",
        partialOutput: partial,
      });

      track(within(Promise.resolve(lifecycle.cancel(2)), "cancelling with unconfirmed cleanup"), () => caller.abort());
      await expect(within(lifecycle.wait(2), "unconfirmed cleanup result")).resolves.toMatchObject(unconfirmed);
      expect(runs.map(({ options }) => options.signal?.aborted)).toEqual([true, true, false]);
      runs[2]!.finish(completed("Unaffected reply"));

      if (mode === "foreground") {
        expect(JSON.parse(textOf(await within(response, "ordered batch results")))).toMatchObject([
          { agent: "scout", status: "cancelled" },
          { agent: "scout", status: "failed", error: unconfirmed.error },
          { agent: "scout", status: "cancelled" },
          { agent: "scout", status: "completed", output: "Unaffected reply" },
        ]);
      }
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
