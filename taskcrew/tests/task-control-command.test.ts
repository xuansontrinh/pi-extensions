import { expect, it, vi } from "vitest";
import { suiteTimeout } from "./support/ownership.js";
import { patient } from "./support/readiness.js";
import {
  expectManagedHidden,
  expectManagedRefusals,
  expectReceipt,
  heldCommand,
  modelRequest,
  nestedCalls,
  setManagedCommands,
  shellHome,
  shellSession,
} from "./support/shell-session.js";
import { cancelInput, controlTool, expectCancellationRequested } from "./support/task-control.js";
import { within } from "./support/task-lifecycle.js";
import { withPendingWork } from "./support/temp-dir.js";

it.each(["On", "Off"] as const)(
  "cancels a directly launched managed command with Managed commands %s without granting extra access",
  suiteTimeout,
  async (setting) => {
    const home = await shellHome();
    const pi = await shellSession(home, { after: [nestedCalls] });
    const retained = "Checkout command progress";
    await withPendingWork(async (track) => {
      const { task, release } = await pi.startHeldCommand(track, "checkout", `console.log('${retained}');`, "");
      const final = track(pi.lifecycle.wait(task), release);
      await vi.waitFor(() => expect(pi.lifecycle.inspect(task)?.output).toContain(retained), patient);
      expect(await pi.command("taskcrew_output", { task }, "original-output")).toMatchObject({
        isError: false,
        text: expect.stringContaining(retained),
      });
      if (setting === "Off") await setManagedCommands(pi, "Off");

      const request = await modelRequest(pi);
      if (setting === "Off") expectManagedHidden(request);
      expect(request.tools).toContain(controlTool);
      const result = await pi.command(controlTool, cancelInput(task), "cancel-command");
      expectCancellationRequested(result, task);
      if (setting === "Off") expect(JSON.stringify(result)).not.toContain(retained);
      await expect(within(final, "the managed command's final result")).resolves.toMatchObject({ status: "cancelled" });
      await within(pi.session.waitForIdle(), "settling the managed command completion turn");

      if (setting === "Off") {
        expectManagedHidden(await modelRequest(pi));
        await expectManagedRefusals(pi, home.cwd, task, retained);
        expect(pi.lifecycle.inspect(task + 1)).toBeUndefined();
      }
      expect(pi.selectionWrites).toEqual([]);
    });
  },
);

it("does not cancel a managed command launched through another tool", suiteTimeout, async () => {
  const home = await shellHome();
  const pi = await shellSession(home, { after: [nestedCalls] });
  const marker = "Nested command started";
  const { command, release } = heldCommand(home.cwd, "nested-control", `console.log('${marker}');`);
  await withPendingWork(async (track) => {
    const turn = pi.startCommand(track, "nested_command", { command, background: true }, "nested-launch", release);
    const task = expectReceipt(await pi.result("nested-launch"));
    await within(turn, "the nested command acknowledgement turn");
    const final = track(pi.lifecycle.wait(task), release);
    await vi.waitFor(() => expect(pi.lifecycle.inspect(task)?.output).toContain(marker), patient);
    expect((await modelRequest(pi)).tools).toContain(controlTool);
    const result = await pi.command(controlTool, cancelInput(task), "refused-nested-command");
    expect(result.isError, result.text).toBe(true);
    expect(pi.lifecycle.inspect(task)?.status).toBe("running");
    await release();
    await expect(within(final, "the nested command completing normally")).resolves.toMatchObject({
      status: "completed",
    });
  });
});
