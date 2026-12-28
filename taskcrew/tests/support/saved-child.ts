import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { RunOptions } from "../../src/runner.js";
import { toolResult } from "./pi-events.js";

export type Message = Parameters<SessionManager["appendMessage"]>[0];

/** What a child Pi saves of a finished call, such as the calls that its tool made. */
export const resultFor = (toolCallId: string, toolName = "read", overrides: Record<string, unknown> = {}) =>
  toolResult({ toolCallId, toolName, ...overrides }) as Message;

/** Saves the whole session of a run's child. */
export async function saveChild({ history }: RunOptions, ...messages: Message[]) {
  const { file, complete } = (await history!.startSession())!;
  const child = SessionManager.open(file);
  messages.forEach((message) => child.appendMessage(message));
  await complete();
}
