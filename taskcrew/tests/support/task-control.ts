import { fauxToolCall } from "@earendil-works/pi-ai";
import { SessionManager, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { expect } from "vitest";
import { backgroundScout } from "./background-conversation.js";
import { scout } from "./display.js";
import { expectReceipt, type shellSession } from "./shell-session.js";
import { trackWithin, type Track } from "./task-lifecycle.js";

type Pi = Awaited<ReturnType<typeof shellSession>>;

export const controlTool = "taskcrew_control";
export const cancelInput = (task: number) => ({ task, action: "cancel" });

export const nestedControlName = "control_through_tool";
export const nestedControl: ExtensionFactory = (api) => {
  api.registerTool({
    name: nestedControlName,
    label: "Control through tool",
    description: "Request task control through another tool.",
    parameters: { type: "object" },
    async execute(_id, input, _signal, _update, ctx) {
      const { result, isError } = await ctx.executeTool(controlTool, input);
      return { ...result, isError, details: { called: controlTool } };
    },
  });
};

export function forkWithCrewLaunch(manager: SessionManager) {
  const launch = manager
    .getBranch()
    .findLast(
      (entry) =>
        entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === "subagent",
    );
  expect(launch, "the original crew launch entry").toBeDefined();
  const fork = SessionManager.forkFrom(manager.getSessionFile()!, manager.getCwd(), manager.getSessionDir());
  expect(fork.getSessionId()).not.toBe(manager.getSessionId());
  expect(fork.getBranch()).toContainEqual(launch);
  return fork;
}

export async function startCrewTask(pi: Pi, track: Track, instructions: string, via = "subagent") {
  const call = { ...backgroundScout(instructions), name: via };
  await trackWithin(track, pi.prompt(call), `the ${via} acknowledgement turn`, pi.close);
  return expectReceipt(await pi.result(call.id));
}

export async function startCrewBatch(pi: Pi, track: Track, instructions: string[]) {
  const call = fauxToolCall("subagent", { tasks: instructions.map(scout), background: true });
  await trackWithin(track, pi.prompt(call), "the batch acknowledgement turn", pi.close);
  const result = await pi.result(call.id);
  expect(result.isError, result.text).toBe(false);
  const receipt = JSON.parse(result.text) as {
    background: boolean;
    tasks: { number: number; status: string }[];
  };
  expect(receipt.background).toBe(true);
  expect(receipt.tasks).toHaveLength(instructions.length);
  expect(receipt.tasks.every(({ number }) => Number.isInteger(number) && number > 0)).toBe(true);
  return receipt.tasks;
}

export function expectCancellationRequested(result: { isError: boolean; text: string }, task: number) {
  expect(result.isError, result.text).toBe(false);
  expect(result.text).toMatch(new RegExp(`\\b${task}\\b`));
  expect(result.text).toMatch(/cancel/i);
  expect(result.text).toMatch(/request|cancell?ing|initiated|pending|accepted|in progress|being/i);
  expectNoTerminationClaim(result.text);
}

export function expectNoTerminationClaim(text: string) {
  expect(text).not.toMatch(
    /(?:#\d+\s+|\b(?:is|was|has(?: been)?)\s+|["']status["']\s*:\s*["'])(?:(?:already|successfully)\s+)?(?:cancelled|canceled|stopped|terminated)\b/i,
  );
}
