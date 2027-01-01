import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fauxToolCall } from "@earendil-works/pi-ai";
import { expect, it, vi } from "vitest";
import { runAgent } from "../src/runner.js";
import { localReply, messageText } from "./support/local-pi.js";
import { CANCEL_LIMIT_MS, suiteTimeout } from "./support/ownership.js";
import { expectGone } from "./support/processes.js";
import { patient } from "./support/readiness.js";
import {
  expectSteeringReceipt,
  realExtension,
  realSteeringSession,
  scriptedSteeringSession,
  steeringModel,
  steerInput,
} from "./support/steering.js";
import { controlTool, startCrewBatch, startCrewTask } from "./support/task-control.js";
import { trackWithin, within } from "./support/task-lifecycle.js";
import { withPendingWork } from "./support/temp-dir.js";

it.each(["confirm", "select", "input", "editor"])(
  "fails a blank-profile task instead of answering its unattended %s dialog",
  suiteTimeout,
  async (dialog) => {
    const { dir, options, requests } = await steeringModel(dialog);
    const controller = new AbortController();
    const deadline = AbortSignal.timeout(CANCEL_LIMIT_MS);
    await withPendingWork(async (track) => {
      const result = await track(
        runAgent({
          ...options,
          agent: { ...options.agent, instructions: "", extensions: [realExtension] },
          resolved: { ...options.resolved, tools: ["read"] },
          signal: AbortSignal.any([controller.signal, deadline]),
        }),
        () => controller.abort(),
      );
      expect(await readFile(join(dir, "steering-dialog"), "utf8")).toBe(dialog);
      expect(result).toMatchObject({
        status: "failed",
        error: expect.stringMatching(new RegExp(`\\b${dialog}\\b`, "i")),
      });
      expect(deadline.aborted).toBe(false);
      expect(requests).toHaveLength(1);
      const pid = Number((await readFile(join(dir, "steering-child.log"), "utf8")).trim());
      expect(pid).toBeGreaterThan(0);
      await expectGone(pid);
    });
  },
);

it.each([
  { profile: "blank", instructions: "" },
  { profile: "custom", instructions: "Retain the original context as you review." },
])(
  "steers the next model request of the same real Pi child after its active tool finishes ($profile profile)",
  suiteTimeout,
  async ({ instructions }) => {
    const { pi, dir, requests, started, release } = await realSteeringSession(instructions);
    const initialTask = "Review the checkout flow.";
    const correction = "Also check the freight totals.";
    await withPendingWork(async (track) => {
      const task = await startCrewTask(pi, track, initialTask);
      const final = track(pi.lifecycle.wait(task), release);
      const pid = await started(task);
      expect(requests).toHaveLength(1);
      const input = steerInput(task, correction);
      const result = await trackWithin(
        track,
        pi.command(controlTool, input, "correct-route"),
        "Pi's steering receipt",
        pi.close,
      );
      expectSteeringReceipt(result, "queued", correction);
      expect(pi.lifecycle.inspect(task)?.status).toBe("running");
      expect(requests).toHaveLength(1);

      await release();
      await expect(within(final, "the original child's final reply")).resolves.toMatchObject({
        status: "completed",
        output: localReply,
      });
      expect(requests).toHaveLength(2);
      const next = requests[1]!;
      expect(messageText(next, "user")).toEqual([`Task: ${initialTask}`, correction]);
      expect(messageText(next, "tool").join("\n")).toContain("The original tool finished.");
      expect(next.messages.map(({ role }) => role).slice(-3)).toEqual(["assistant", "tool", "user"]);
      expect(await readFile(join(dir, "steering-child.log"), "utf8")).toBe(`${pid}\n`);
      await expectGone(pid);
    });
  },
);

it(
  "matches overlapping steer replies by request and sends each steer only to its chosen child",
  suiteTimeout,
  async () => {
    const { pi, running, messages } = await scriptedSteeringSession({ maxConcurrency: 2 });
    await withPendingWork(async (track) => {
      const [target, sibling] = await startCrewBatch(pi, track, ["target", "sibling"]);
      const a = target!.number;
      const b = sibling!.number;
      const pids = await Promise.all([running(a, "target"), running(b, "sibling")]);
      const steers = [
        { task: a, message: "queue concurrently", disposition: "queued" },
        { task: a, message: "handle concurrently", disposition: "handled" },
        { task: b, message: "review the other route", disposition: "queued" },
      ] as const;
      const calls = steers.map(({ task, message }) => fauxToolCall(controlTool, steerInput(task, message)));
      await trackWithin(track, pi.prompt(...calls), "the overlapping steer calls", pi.close);
      for (const [index, call] of calls.entries()) {
        const { disposition, message } = steers[index]!;
        expectSteeringReceipt(await pi.result(call.id), disposition, message);
      }
      expect((await messages("target")).sort()).toEqual([steers[0].message, steers[1].message].sort());
      expect(await messages("sibling")).toEqual([steers[2].message]);
      await pi.close();
      await Promise.all(pids.map(expectGone));
    });
  },
);

it.each([
  { event: "cancellation", message: "wait for cancellation", finalStatus: "cancelled" },
  { event: "child exit", message: "exit before replying", finalStatus: "failed" },
  { event: "RPC failure", message: "reject this message", finalStatus: undefined },
] as const)(
  "settles a pending steer after $event without affecting a live sibling",
  suiteTimeout,
  async ({ event, message, finalStatus }) => {
    const { pi, running, messages } = await scriptedSteeringSession({ maxConcurrency: 2 });
    await withPendingWork(async (track) => {
      const [target, sibling] = await startCrewBatch(pi, track, ["target", "sibling"]);
      const a = target!.number;
      const b = sibling!.number;
      const pids = await Promise.all([running(a, "target"), running(b, "sibling")]);
      const final = track(pi.lifecycle.wait(a), pi.close);
      const call = fauxToolCall(controlTool, steerInput(a, message));
      const turn = track(pi.prompt(call), pi.close);
      if (event === "cancellation") {
        await vi.waitFor(async () => {
          const received = await messages("target");
          expect(received.includes(message) || pi.results.some(({ toolCallId }) => toolCallId === call.id)).toBe(true);
        }, patient);
        const early = pi.results.find(({ toolCallId }) => toolCallId === call.id);
        expect(await messages("target"), JSON.stringify(early?.result.content)).toEqual([message]);
        pi.lifecycle.cancel(a);
      }
      await within(turn, `the steer returning after ${event}`);
      const result = await pi.result(call.id);
      expect(result.isError, result.text).toBe(true);
      expect(JSON.stringify(result)).not.toContain(message);
      expect(await messages("target"), result.text).toEqual([message]);
      if (finalStatus) {
        await expect(within(final, "the ended target's result")).resolves.toMatchObject({ status: finalStatus });
        await expectGone(pids[0]!);
      }
      expect(pi.lifecycle.inspect(b)?.status).toBe("running");
      expect(await messages("sibling")).toEqual([]);
      const next = "Keep checking the other route.";
      expectSteeringReceipt(
        await trackWithin(
          track,
          pi.command(controlTool, steerInput(b, next), "keep-sibling"),
          "the sibling's receipt",
          pi.close,
        ),
        "queued",
        next,
      );
      expect(await messages("sibling")).toEqual([next]);
      await pi.close();
      await Promise.all(pids.map(expectGone));
    });
  },
);
