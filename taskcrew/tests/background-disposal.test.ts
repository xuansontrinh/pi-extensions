import { expect, it, vi } from "vitest";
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
