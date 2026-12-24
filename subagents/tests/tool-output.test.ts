import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { answerRuns, callTool, completed, sessionTool, textOf, toolContext } from "./support/delegation.js";
import { scoutHome } from "./support/inspection.js";

vi.mock("../src/runner.js");

async function singleReply(reply: string) {
  const home = await scoutHome();
  answerRuns(() => completed(reply));
  return callTool(sessionTool(home), { agent: "scout", task: "Look" }, toolContext(home.cwd));
}

const START = "BEGIN-";
const ofBytes = (bytes: number) => START + "a".repeat(bytes - START.length);
const ofLines = (lines: number) => [START, ...Array<string>(lines - 1).fill("x")].join("\n");
const ofMultibyteBytes = (bytes: number) => START + "é".repeat((bytes - START.length) / 2);

describe("single-agent reply within Pi's output limits", () => {
  it.each([
    ["JSON with a trailing newline", '{"verdict":"clean"}\n'],
    ["exactly the byte limit on one line", ofBytes(DEFAULT_MAX_BYTES)],
    ["exactly the byte limit in multibyte text", ofMultibyteBytes(DEFAULT_MAX_BYTES)],
    ["exactly the line limit", ofLines(DEFAULT_MAX_LINES)],
    ["leading and trailing whitespace", "  padded\n\n"],
  ])("returns %s unchanged with nothing added", async (_name, reply) => {
    const result = await singleReply(reply);

    expect(result.content).toEqual([{ type: "text", text: reply }]);
    expect(result.isError).not.toBe(true);
  });
});

describe("single-agent reply over Pi's output limits", () => {
  it.each([
    ["one byte over the byte limit", ofBytes(DEFAULT_MAX_BYTES + 1)],
    ["one byte over the byte limit in multibyte text", ofMultibyteBytes(DEFAULT_MAX_BYTES) + "a"],
    ["few characters but more bytes than the limit", START + "é".repeat(DEFAULT_MAX_BYTES * 0.6)],
    ["one line over the line limit", ofLines(DEFAULT_MAX_LINES + 1)],
  ])("returns a size-limit error without the reply for %s", async (_name, reply) => {
    const result = await singleReply(reply);
    const text = textOf(result);

    expect(result.isError).toBe(true);
    expect(text).toMatch(/limit/i);
    expect(text.length).toBeLessThan(1000);
    expect(text).not.toContain(START);
    expect(() => JSON.parse(text) as unknown).toThrow();
  });

  it("keeps the complete original reply in the tool details", async () => {
    const reply = `${ofLines(DEFAULT_MAX_LINES + 1)}\n"quoted"`;

    const result = await singleReply(reply);

    expect(JSON.stringify(result.details)).toContain(JSON.stringify(reply).slice(1, -1));
  });
});
