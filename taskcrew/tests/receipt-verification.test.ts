import { expect, it } from "vitest";
import { matchesBackgroundReceipt } from "../src/verification.js";
import { withUnreadable } from "./support/outcomes.js";

const text = JSON.stringify({ background: true, tasks: [{ number: 12, status: "running" }] });
const block = { type: "text", text };
const receipt = { content: [block], details: { background: true }, isError: false };

it("verifies the original single-block background receipt", () => {
  expect(matchesBackgroundReceipt(receipt, text)).toBe(true);
});

it.each([
  ["reported an error", { isError: true }],
  ["lost its background marker", { details: undefined }],
  ["changed status for the same task number", { content: [{ ...block, text: text.replace("running", "queued") }] }],
  ["added a second text block", { content: [block, { type: "text", text: "" }] }],
])("does not verify a background receipt that %s", (_reason, overrides) => {
  expect(matchesBackgroundReceipt({ ...receipt, ...overrides }, text)).toBe(false);
});

it.each(["isError", "details", "details.background", "content", "content.0.type", "content.0.text"])(
  "does not verify a background receipt with unreadable %s",
  (path) => {
    expect(matchesBackgroundReceipt(withUnreadable(receipt, path), text)).toBe(false);
  },
);
