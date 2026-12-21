import { describe, expect, it } from "vitest";
import { parse, updatesReporting } from "./support/parse-events.js";
import { agentEnd, assistantEnd, jsonl, settled } from "./support/pi-events.js";
import { runToEnd } from "./support/run-agent.js";

const update = updatesReporting({ input: 39, output: 7, cost: { total: 0.07 } });
const delta = update({ type: "text_delta", contentIndex: 0, delta: "Half" });

const nestedRecords = {
  done: (overrides: Record<string, unknown>) => ({
    type: "done",
    reason: "stop",
    message: assistantEnd("x", overrides).message,
  }),
  error: (overrides: Record<string, unknown>) => ({
    type: "error",
    reason: "error",
    error: assistantEnd("", { stopReason: "error", ...overrides }).message,
  }),
};

const malformedFields = [
  ["a numeric stop reason", { stopReason: 42 }],
  ["a null stop reason", { stopReason: null }],
  ["an object error message", { errorMessage: {} }],
  ["a numeric error message", { errorMessage: 7 }],
] as const;

describe.each(["done", "error"] as const)("a nested %s update", (kind) => {
  it.each(malformedFields)("with %s is reported as malformed", (_name, overrides) => {
    const record = update(nestedRecords[kind](overrides));

    expect(parse(record)).toEqual([{ type: "malformed", line: JSON.stringify(record) }]);
  });

  it("with a string stop reason and error message is reported with its usage", () => {
    const record = update(nestedRecords[kind]({ stopReason: "stop", errorMessage: "529 overloaded" }));

    expect(parse(record)).toEqual([expect.objectContaining({ type: "assistant_update" })]);
  });

  it.each(malformedFields)("with %s fails the run even when a valid answer follows", async (_name, overrides) => {
    const result = await runToEnd([
      {
        stdout: jsonl(delta, update(nestedRecords[kind](overrides)), assistantEnd("Final"), agentEnd(), settled()),
      },
    ]);

    expect(result.status).toBe("failed");
    expect(result.output).toBeUndefined();
    expect(result.error).toMatch(/malformed/i);
  });

  it.each(malformedFields)("with %s does not replace the usage streamed before it", async (_name, overrides) => {
    const malformed = update(nestedRecords[kind](overrides), { input: 500, output: 400, cost: { total: 5 } });

    const result = await runToEnd([
      {
        stdout: jsonl(
          delta,
          malformed,
          assistantEnd("", { stopReason: "error", errorMessage: "boom", usage: {} }),
          agentEnd(),
          settled(),
        ),
      },
    ]);

    expect(result).toMatchObject({
      status: "failed",
      partialOutput: "Half",
      usage: { input: 39, output: 7, cost: 0.07 },
    });
  });
});
