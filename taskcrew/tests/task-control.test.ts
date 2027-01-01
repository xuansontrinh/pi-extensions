import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { runAgent } from "../src/runner.js";
import {
  completionMessages,
  messageText,
  observeConversation,
  waitForCompletion,
} from "./support/background-conversation.js";
import { holdRuns, startedTasks, waitForStartedTasks } from "./support/delegation.js";
import { gate } from "./support/display.js";
import { scoutHome } from "./support/inspection.js";
import { suiteTimeout } from "./support/ownership.js";
import { cancelled, completed, failed } from "./support/run-results.js";
import { modelRequest, shellSession } from "./support/shell-session.js";
import {
  cancelInput,
  controlTool,
  expectCancellationRequested,
  expectNoTerminationClaim,
  startCrewBatch,
  startCrewTask,
} from "./support/task-control.js";
import { trackWithin, within } from "./support/task-lifecycle.js";
import { withPendingWork } from "./support/temp-dir.js";

vi.mock("../src/runner.js");

it.each(["active", "per-turn"] as const)(
  "declares the control tool until Pi omits it from the %s selection, then refuses cancellation",
  suiteTimeout,
  async (selection) => {
    let selected: string[] | undefined;
    const policy: ExtensionFactory = (api) => {
      api.on("before_agent_start", ({ systemPromptOptions }) => {
        if (selection === "per-turn" && selected) systemPromptOptions.selectedTools = selected;
      });
    };
    const pi = await shellSession(await scoutHome(), { after: [policy] });
    const runs = holdRuns();
    await withPendingWork(async (track) => {
      const task = await startCrewTask(pi, track, "Review the checkout flow");
      await waitForStartedTasks(runs, 1);
      const { tools } = await modelRequest(pi);
      expect(tools).toContain(controlTool);
      selected = tools.filter((name) => name !== controlTool);
      if (selection === "active") pi.session.setActiveToolsByName(selected);

      expect((await modelRequest(pi)).tools).toEqual(selected);
      expect((await pi.command(controlTool, cancelInput(task), "omitted-control")).isError).toBe(true);
      expect(runs[0]!.options.signal?.aborted).toBe(false);
      expect(pi.lifecycle.inspect(task)?.status).toBe("running");
      expect(pi.session.getActiveToolNames().toSorted()).toEqual(selected);
      expect(pi.selectionWrites).toEqual([]);
    });
  },
);

it("rejects invalid task numbers, unsupported actions and a message on cancellation", suiteTimeout, async () => {
  const pi = await shellSession(await scoutHome());
  const runs = holdRuns();
  await withPendingWork(async (track) => {
    const task = await startCrewTask(pi, track, "Review the checkout flow");
    await waitForStartedTasks(runs, 1);
    expect((await modelRequest(pi)).tools).toContain(controlTool);
    const inputs = [
      { action: "cancel" },
      ...[0, -task, task + 0.5, String(task), task + 1000].map((invalid) => ({ action: "cancel", task: invalid })),
      { task },
      { task, action: "stop" },
      { ...cancelInput(task), message: "Do not forward these instructions" },
      { ...cancelInput(task), message: "" },
    ];
    const calls = inputs.map((input) => fauxToolCall(controlTool, input));
    await trackWithin(track, pi.prompt(...calls), "the invalid control calls", pi.close);
    for (const [index, call] of calls.entries()) {
      const result = await pi.result(call.id);
      expect(result.isError, `${JSON.stringify(inputs[index])}: ${result.text}`).toBe(true);
    }
    expect(runs[0]!.options.signal?.aborted).toBe(false);
    expect(pi.lifecycle.inspect(task)?.status).toBe("running");
  });
});

it.each(["queued", "running"] as const)(
  "cancels a %s crew member by number and leaves its batch sibling to complete",
  suiteTimeout,
  async (status) => {
    const observed = observeConversation();
    const pi = await shellSession(await scoutHome({ maxConcurrency: 1 }), { after: [observed.extension] });
    const partial = "Partial findings before cancellation";
    const runs = holdRuns(() => ({ ...cancelled, partialOutput: partial }));
    const instructions = ["Review cart", "Review totals"];
    await withPendingWork(async (track) => {
      const tasks = await startCrewBatch(pi, track, instructions);
      expect(tasks.map((task) => task.status)).toEqual(["running", "queued"]);
      const siblingIndex = status === "running" ? 1 : 0;
      const target = tasks[1 - siblingIndex]!;
      const sibling = tasks[siblingIndex]!;
      await waitForStartedTasks(runs, 1);
      runs[0]!.options.onStart?.();
      expect(pi.lifecycle.inspect(target.number)?.status).toBe(status);

      const result = await pi.command(controlTool, cancelInput(target.number), "cancel-member");
      expectCancellationRequested(result, target.number);
      await expect(
        within(pi.lifecycle.wait(target.number), "the cancelled member's final result"),
      ).resolves.toMatchObject(
        status === "running" ? { status: "cancelled", partialOutput: partial } : { status: "cancelled" },
      );
      await waitForStartedTasks(runs, siblingIndex + 1);
      const other = runs[siblingIndex]!;
      expect(other.options.signal?.aborted).toBe(false);
      const reply = "The other crew member completed its review.";
      pi.model.appendResponses([fauxAssistantMessage("Received the batch result.")]);
      other.finish(completed(reply));
      await expect(within(pi.lifecycle.wait(sibling.number), "the sibling's final result")).resolves.toMatchObject({
        status: "completed",
        output: reply,
      });
      const report = await waitForCompletion(observed, reply);
      const text = completionMessages(report, reply)
        .map(({ content }) => messageText(content))
        .join("\n");
      expect(text).toContain(`#${target.number}`);
      expect(text).toMatch(/\bcancelled\b/i);
      await within(pi.session.waitForIdle(), "settling the batch completion turn");
      expect(startedTasks(runs)).toEqual(status === "running" ? instructions : [instructions[0]]);
    });
  },
);

it(
  "acknowledges cancellation before cleanup and reports the cleanup failure once despite repeated calls",
  suiteTimeout,
  async () => {
    const observed = observeConversation();
    const pi = await shellSession(await scoutHome(), { after: [observed.extension] });
    const cleanup = gate();
    const aborts = vi.fn();
    const failure = failed("Could not confirm termination; commands may still be running");
    vi.mocked(runAgent)
      .mockReset()
      .mockImplementation(async ({ signal, onStart }) => {
        signal?.addEventListener("abort", aborts, { once: true });
        onStart?.();
        await cleanup.opened;
        return failure;
      });
    await withPendingWork(async (track) => {
      track(cleanup.opened, cleanup.open);
      const task = await startCrewTask(pi, track, "Review the checkout flow");
      const final = track(pi.lifecycle.wait(task), cleanup.open);
      const settle = vi.fn();
      track(final.then(settle), cleanup.open);
      const calls = ["cancel-running", "repeat-cancel"].map((id) =>
        fauxToolCall(controlTool, cancelInput(task), { id }),
      );
      await trackWithin(track, pi.prompt(...calls), "both cancellation calls returning before cleanup", cleanup.open);
      const results = await Promise.all(calls.map(({ id }) => pi.result(id)));
      const acknowledgement = results.find(({ isError }) => !isError);
      expect(acknowledgement, results.map(({ text }) => text).join("; ")).toBeDefined();
      expectCancellationRequested(acknowledgement!, task);
      for (const { text } of results) expectNoTerminationClaim(text);
      expect(aborts).toHaveBeenCalledOnce();
      expect(settle).not.toHaveBeenCalled();

      pi.model.appendResponses([fauxAssistantMessage("Received the cleanup warning.")]);
      cleanup.open();
      await expect(within(final, "the failure after cleanup")).resolves.toMatchObject(failure);
      await waitForCompletion(observed, failure.error!);
      await within(pi.session.waitForIdle(), "settling the cleanup failure notification");
      expect(pi.lifecycle.inspect(task)).toMatchObject({ status: "failed", error: failure.error });
      expect(pi.session.messages.filter(({ role }) => role === "custom")).toHaveLength(1);
      expect(runAgent).toHaveBeenCalledOnce();
    });
  },
);

it.each(["before the call", "as the call starts"] as const)(
  "leaves the completed result and the running sibling alone when a crew member finishes %s",
  suiteTimeout,
  async (timing) => {
    let finishTarget: () => Promise<unknown>;
    const raceCompletion: ExtensionFactory = (api) => {
      api.on("tool_call", async ({ toolName }) => {
        if (toolName === controlTool && timing === "as the call starts") await finishTarget();
      });
    };
    const pi = await shellSession(await scoutHome({ maxConcurrency: 2 }), { after: [raceCompletion] });
    const runs = holdRuns();
    await withPendingWork(async (track) => {
      const [target, sibling] = await startCrewBatch(pi, track, ["Review cart", "Review totals"]);
      await waitForStartedTasks(runs, 2);
      const outcome = completed("Cart review already finished.");
      finishTarget = async () => {
        runs[0]!.finish(outcome);
        await within(pi.lifecycle.wait(target!.number), "the target completing naturally");
      };
      if (timing === "before the call") await finishTarget();
      expect((await modelRequest(pi)).tools).toContain(controlTool);
      const result = await pi.command(controlTool, cancelInput(target!.number), "completed-target");
      expectNoTerminationClaim(result.text);
      expect(runs[0]!.finished).toBe(true);
      expect(runs.map(({ options }) => options.signal?.aborted)).toEqual([false, false]);
      expect(pi.lifecycle.inspect(sibling!.number)?.status).toBe("running");
      await expect(within(pi.lifecycle.wait(target!.number), "the unchanged final result")).resolves.toMatchObject(
        outcome,
      );
    });
  },
);
