import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { fauxToolCall } from "@earendil-works/pi-ai";
import { SessionManager, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { nestedCrew, reviewCartTool } from "./support/delegation.js";
import { localReply, messageText } from "./support/local-pi.js";
import { suiteTimeout } from "./support/ownership.js";
import { readPid } from "./support/processes.js";
import { patient } from "./support/readiness.js";
import { shellHome, shellSession } from "./support/shell-session.js";
import { expectSteeringReceipt, realSteeringSession, scriptedSteeringSession, steerInput } from "./support/steering.js";
import { controlTool, startCrewBatch, startCrewTask } from "./support/task-control.js";
import { holdTask, trackWithin, within } from "./support/task-lifecycle.js";
import { withPendingWork, writeFileIn } from "./support/temp-dir.js";

it(
  "explains why queued and starting tasks cannot be steered and refuses finished tasks and invalid messages",
  suiteTimeout,
  async () => {
    const { home, pi, running, messages } = await scriptedSteeringSession({ maxConcurrency: 1 }, { holdStartup: true });
    const message = "Change the search filter.";
    const releaseStartup = async () => {
      await writeFileIn(home.cwd, "release-startup", "");
    };
    await withPendingWork(async (track) => {
      track(Promise.resolve(), releaseStartup);
      const [target, waiting] = await startCrewBatch(pi, track, ["target", "completed"]);
      const a = target!.number;
      const b = waiting!.number;
      await readPid(join(home.cwd, "starting"));
      const refusals = [
        { task: a, reason: /start(?:ing|up)|not (?:yet )?ready/i },
        { task: b, reason: /queu|waiting (?:to start|for a slot)/i },
      ];
      const calls = refusals.map(({ task }) => fauxToolCall(controlTool, steerInput(task, message)));
      await trackWithin(track, pi.prompt(...calls), "the startup and queue refusals", pi.close);
      for (const [index, call] of calls.entries()) {
        const result = await pi.result(call.id);
        expect(result.isError, result.text).toBe(true);
        expect(result.text).toMatch(refusals[index]!.reason);
      }

      await releaseStartup();
      await running(a, "target");
      expect(await messages("target")).toEqual([]);
      const invalid = [undefined, "", " \n\t ", 42].map((value) =>
        fauxToolCall(controlTool, { task: a, action: "steer", ...(value !== undefined && { message: value }) }),
      );
      await trackWithin(track, pi.prompt(...invalid), "the invalid steering calls", pi.close);
      for (const call of invalid) {
        const result = await pi.result(call.id);
        expect(result.isError, result.text).toBe(true);
      }
      expect(await messages("target")).toEqual([]);
      const accepted = await trackWithin(
        track,
        pi.command(controlTool, steerInput(a, message), "running"),
        "the ready task's receipt",
        pi.close,
      );
      expectSteeringReceipt(accepted, "queued", message);
      expect(await messages("target")).toEqual([message]);

      pi.lifecycle.cancel(a);
      await expect(within(pi.lifecycle.wait(b), "the waiting task's natural completion")).resolves.toMatchObject({
        status: "completed",
        output: "Already completed.",
      });
      const finished = await trackWithin(
        track,
        pi.command(controlTool, steerInput(b, message), "finished"),
        "the finished task refusal",
        pi.close,
      );
      expect(finished.isError, finished.text).toBe(true);
      expect(await messages("completed")).toEqual([]);
    });
  },
);

it("refuses steering a live managed command without stopping it", suiteTimeout, async () => {
  const pi = await shellSession(await shellHome());
  await withPendingWork(async (track) => {
    const marker = "Live checkout command";
    const { task, release } = await pi.startHeldCommand(track, "checkout-command", `console.log('${marker}');`, "");
    const final = track(pi.lifecycle.wait(task), release);
    await vi.waitFor(() => expect(pi.lifecycle.inspect(task)?.output).toContain(marker), patient);
    const result = await trackWithin(
      track,
      pi.command(controlTool, steerInput(task, "Use a narrower filter."), "command-steer"),
      "the managed command refusal",
      pi.close,
    );
    expect(result.isError, result.text).toBe(true);
    expect(result.text).toMatch(/subagent|crew member|command/i);
    expect(pi.lifecycle.inspect(task)?.status).toBe("running");
    await release();
    await expect(within(final, "the unaffected command finishing")).resolves.toMatchObject({ status: "completed" });
  });
});

const nestedControlName = "steer_through_tool";
const nestedControl: ExtensionFactory = (api) => {
  api.registerTool({
    name: nestedControlName,
    label: "Steer through tool",
    description: "Request steering through another tool.",
    parameters: { type: "object" },
    async execute(_id, input, _signal, _update, ctx) {
      const { result, isError } = await ctx.executeTool(controlTool, input);
      return { ...result, isError, details: { called: controlTool } };
    },
  });
};

it(
  "restricts steering to direct calls and launches with verified ownership on the originating branch",
  suiteTimeout,
  async () => {
    const { pi, running, messages } = await scriptedSteeringSession(
      { maxConcurrency: 2 },
      { after: [nestedCrew, nestedControl] },
    );
    const { sessionManager } = pi.session;
    const message = "Prioritize the second item.";
    await withPendingWork(async (track) => {
      await trackWithin(track, pi.prompt(), "the common branch point", pi.close);
      const common = sessionManager.getLeafId()!;
      const direct = await startCrewTask(pi, track, "direct");
      const nested = await startCrewTask(pi, track, "nested", reviewCartTool);
      const origin = sessionManager.getLeafId()!;
      await Promise.all([running(direct, "direct"), running(nested, "nested")]);
      const unverified = holdTask(track, pi.lifecycle, { kind: "agent" });
      (await unverified.execution()).onStart();
      const calls = [
        fauxToolCall(nestedControlName, steerInput(direct, message)),
        fauxToolCall(controlTool, steerInput(nested, message)),
        fauxToolCall(controlTool, steerInput(unverified.number, message)),
      ];
      await trackWithin(track, pi.prompt(...calls), "the unowned steering calls", pi.close);
      for (const call of calls) {
        const result = await pi.result(call.id);
        expect(result.isError, result.text).toBe(true);
        if (call.name === nestedControlName) expect(result.details).toMatchObject({ called: controlTool });
      }
      expect(await pi.session.navigateTree(common)).toMatchObject({ cancelled: false });
      const elsewhere = await trackWithin(
        track,
        pi.command(controlTool, steerInput(direct, message), "elsewhere"),
        "the sibling branch refusal",
        pi.close,
      );
      expect(elsewhere.isError, elsewhere.text).toBe(true);
      expect(await messages("direct")).toEqual([]);
      expect(await messages("nested")).toEqual([]);

      expect(await pi.session.navigateTree(origin)).toMatchObject({ cancelled: false });
      const accepted = await trackWithin(
        track,
        pi.command(controlTool, steerInput(direct, message), "origin"),
        "the originating branch's receipt",
        pi.close,
      );
      expectSteeringReceipt(accepted, "queued", message);
      expect(await messages("direct")).toEqual([message]);
      expect(await messages("nested")).toEqual([]);
    });
  },
);

it("does not grant steering authority from copied launch history in another session", suiteTimeout, async () => {
  const { pi, home, running, messages } = await scriptedSteeringSession(undefined, { persist: true });
  const manager = pi.session.sessionManager;
  await withPendingWork(async (track) => {
    const task = await startCrewTask(pi, track, "target");
    await running(task, "target");
    const forkManager = SessionManager.forkFrom(manager.getSessionFile()!, home.cwd, manager.getSessionDir());
    expect(forkManager.getSessionId()).not.toBe(manager.getSessionId());
    expect(forkManager.getBranch()).toContainEqual(
      expect.objectContaining({
        type: "message",
        message: expect.objectContaining({ role: "toolResult", toolName: "subagent" }),
      }),
    );
    const fork = await shellSession(home, { sessionManager: forkManager });
    const refusal = await trackWithin(
      track,
      fork.command(controlTool, steerInput(task, "Use the copied plan."), "copied"),
      "the copied history refusal",
      fork.close,
    );
    expect(refusal.isError, refusal.text).toBe(true);
    expect(await messages("target")).toEqual([]);
    const message = "Use the original plan.";
    const allowed = await trackWithin(
      track,
      pi.command(controlTool, steerInput(task, message), "original"),
      "the original session's receipt",
      pi.close,
    );
    expectSteeringReceipt(allowed, "queued", message);
    expect(await messages("target")).toEqual([message]);
  });
});

it(
  "distinguishes Pi's queue from extension handling without copying message text into receipts or TaskCrew logs",
  suiteTimeout,
  async () => {
    const { pi, dir, agentDir, requests, started, release } = await realSteeringSession("Review the sample.", true);
    const handled = "Consume privately: review code FIR-9103.";
    const queued = "Queue privately: check report FIR-2104.";
    await withPendingWork(async (track) => {
      const task = await startCrewTask(pi, track, "Review the checkout flow.");
      const final = track(pi.lifecycle.wait(task), release);
      await started(task);
      for (const [disposition, message] of [
        ["handled", handled],
        ["queued", queued],
      ] as const) {
        const result = await trackWithin(
          track,
          pi.command(controlTool, steerInput(task, message), disposition),
          `the ${disposition} receipt`,
          pi.close,
        );
        expectSteeringReceipt(result, disposition, message);
      }
      expect(await readFile(join(dir, "steering-consumed"), "utf8")).toBe(handled);
      expect(requests).toHaveLength(1);
      await release();
      await expect(within(final, "the steered run completing")).resolves.toMatchObject({
        status: "completed",
        output: localReply,
      });
      expect(messageText(requests[1]!, "user")).toEqual(["Task: Review the checkout flow.", queued]);
      const storage = join(agentDir, "taskcrew");
      const files = await readdir(storage, { recursive: true, withFileTypes: true });
      const taskCrewFiles = files.filter((file) => file.isFile() && !file.name.endsWith(".jsonl"));
      expect(taskCrewFiles.some((file) => file.name.endsWith(".record"))).toBe(true);
      const logs = await Promise.all(taskCrewFiles.map((file) => readFile(join(file.parentPath, file.name), "utf8")));
      const evidence = JSON.stringify({ logs, task: pi.lifecycle.inspect(task) });
      expect(evidence).not.toContain(handled);
      expect(evidence).not.toContain(queued);
    });
  },
);
