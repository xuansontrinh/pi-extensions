import { createEventParser } from "../../src/events.js";
import { jsonl } from "./pi-events.js";

export const parse = (...records: unknown[]) => createEventParser().write(Buffer.from(jsonl(...records)));

/** Builds streaming updates that report `defaultUsage` unless a call supplies its own. */
export const updatesReporting =
  (defaultUsage: unknown) =>
  (assistantMessageEvent: unknown, usage: unknown = defaultUsage) => ({
    type: "message_update",
    usage,
    assistantMessageEvent,
  });
