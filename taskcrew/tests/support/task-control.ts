import { fauxToolCall } from "@earendil-works/pi-ai";
import { expect } from "vitest";
import { backgroundScout } from "./background-conversation.js";
import { scout } from "./display.js";
import { expectReceipt, type shellSession } from "./shell-session.js";
import { trackWithin, type Track } from "./task-lifecycle.js";

type Pi = Awaited<ReturnType<typeof shellSession>>;

export const controlTool = "taskcrew_control";
export const cancelInput = (task: number) => ({ task, action: "cancel" });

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
  expect(result.text).not.toMatch(
    /(?:#\d+\s+|\bis\s+|\bwas\s+|\bhas been\s+|["']status["']\s*:\s*["'])(?:cancelled|canceled|stopped|terminated)\b/i,
  );
}
