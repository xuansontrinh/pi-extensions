import { assistantEnd } from "./pi-events.js";

const answer = [{ type: "text", text: "x" }];

/** Message records that the parser must report as malformed and the runner must not turn into a success. */
export const malformedMessageRecords = [
  ["a tool call block without its fields", assistantEnd("x", { content: [...answer, { type: "toolCall" }] })],
  ["a content block with an empty type", assistantEnd("x", { content: [...answer, { type: "" }] })],
  ["an assistant message with null usage", assistantEnd("x", { usage: null })],
  [
    "an assistant message with null token counts and cost",
    assistantEnd("x", { usage: { input: null, output: null, cost: null } }),
  ],
  ["a message_end with an empty role and null content", { type: "message_end", message: { role: "", content: null } }],
  ["an assistant message start without a role", { type: "message_start", message: {} }],
  [
    "an assistant message start with a null content block",
    { type: "message_start", message: { role: "assistant", content: [null] } },
  ],
] as const;
