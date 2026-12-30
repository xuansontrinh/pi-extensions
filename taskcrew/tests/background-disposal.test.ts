import { expect, it, onTestFinished, vi } from "vitest";
import * as renderer from "../src/renderer.js";
import { backgroundScout } from "./support/background-conversation.js";
import { completed, holdRuns, waitForStartedTasks } from "./support/delegation.js";
import { scoutHome } from "./support/inspection.js";
import { suiteTimeout } from "./support/ownership.js";
import { expectReceipt, heldCommand, shellHome, shellSession } from "./support/shell-session.js";
import { within } from "./support/task-lifecycle.js";
import { withPendingWork } from "./support/temp-dir.js";

vi.mock("../src/runner.js");

async function checkDisposal(
  { session, lifecycle }: Awaited<ReturnType<typeof shellSession>>,
  task: number,
  finish: () => void | Promise<void>,
  disposeBeforeCompletion: boolean,
) {
  const wake = vi.spyOn(session, "sendUserMessage");
  const sent = vi.spyOn(session, "sendCustomMessage");
  const shutdown = vi.spyOn(lifecycle, "shutdown");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    if (disposeBeforeCompletion) session.dispose();
    await finish();
    await within(lifecycle.wait(task), "the task finishing");
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    if (!disposeBeforeCompletion) session.dispose();
    await vi.runOnlyPendingTimersAsync();
    expect(shutdown).not.toHaveBeenCalled();
    expect(wake).not.toHaveBeenCalled();
    expect(sent).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
}

it.each([false, true])(
  "discards crew completion after direct SDK disposal (disposes before the result: %s)",
  suiteTimeout,
  async (disposeBeforeCompletion) => {
    const pi = await shellSession(await scoutHome(), { mode: "rpc" });
    const runs = holdRuns();
    await withPendingWork(async (track) => {
      await track(pi.prompt(backgroundScout("Check independently.")), pi.close);
      await waitForStartedTasks(runs, 1);
      await checkDisposal(pi, 1, () => runs[0]!.finish(completed("Late crew reply")), disposeBeforeCompletion);
    });
  },
);

it("clears the live board after direct SDK disposal with a task still running", suiteTimeout, async () => {
  const live = vi.spyOn(renderer, "createLiveArea");
  onTestFinished(() => void live.mockRestore());
  const pi = await shellSession(await scoutHome());
  const runs = holdRuns();
  await withPendingWork(async (track) => {
    await track(pi.prompt(backgroundScout("Check independently.")), pi.close);
    await waitForStartedTasks(runs, 1);
    const board = live.mock.results[0]!.value;
    try {
      expect(board.render(110).join("\n")).toContain("scout");
      pi.session.dispose();
      expect(board.render(110)).toEqual([]);
    } finally {
      runs[0]!.finish(completed("Late crew reply"));
      await within(pi.lifecycle.wait(1), "finishing the disposed session's task");
    }
  });
});

it("discards a command completion that settles after direct SDK disposal", suiteTimeout, async () => {
  const home = await shellHome();
  const pi = await shellSession(home);
  const work = heldCommand(home.cwd, "dispose", "", "console.log('Late command output');");
  await withPendingWork(async (track) => {
    const turn = pi.startCommand(
      track,
      "taskcrew_command",
      { command: work.command, background: true },
      "dispose",
      work.release,
    );
    const task = expectReceipt(await pi.result("dispose"));
    await turn;
    await checkDisposal(pi, task, work.release, true);
  });
});
