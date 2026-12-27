import { describe, expect, it, vi } from "vitest";
import { completed } from "./support/delegation.js";
import { EXPAND, openPiRunning, scout, type Pi } from "./support/display.js";

vi.mock("../src/runner.js");

// Pi itself never writes any of these, so finding one means that it came from the call.
const CONTROLS = ["\x1b[2J\x1b[3J", "\x1b]0;hijacked\x07", "\x9b5;5H"];
const HOSTILE = CONTROLS.join("");
const task = `Review${HOSTILE} auth`;

async function toggleExpansion(pi: Pi) {
  for (let presses = 0; presses < 2; presses++) {
    pi.press(EXPAND);
    await pi.settle();
  }
}

const controlsWritten = (pi: Pi) => CONTROLS.filter((control) => pi.written().includes(control));

describe("control sequences in the arguments of a call", { timeout: 20_000 }, () => {
  it.each([
    ["the task", scout(task), 1],
    ["a task of a batch", { tasks: [scout(task), scout("Review billing")] }, 2],
    ["the title", { ...scout("Review auth"), title: task }, 1],
    ["the agent", { agent: `ghost${HOSTILE}`, task: "Review auth" }, 0],
    ["the model", { ...scout("Review auth"), model: `acme/fast${HOSTILE}` }, 1],
    ["a rejected thinking level", { ...scout("Review auth"), thinkingLevel: HOSTILE }, 0],
  ])(
    "never reach the terminal from %s, collapsed or expanded, and stay in the saved call",
    async (_field, call, started) => {
      const pi = await openPiRunning([call], { started });
      await toggleExpansion(pi);
      for (const { options } of pi.runs) await pi.finish(options.task);
      await pi.parentReplied();
      await toggleExpansion(pi);

      expect(pi.contexts[0]).toContainEqual(
        expect.objectContaining({ content: [expect.objectContaining({ type: "toolCall", arguments: call })] }),
      );
      await pi.toggleExpansion();
      expect(pi.screen()).toContain("Review");
      expect(controlsWritten(pi)).toEqual([]);
    },
  );

  it("are given to the agent as they are, and its reply to the parent, while both are shown without them", async () => {
    const pi = await openPiRunning([scout(task)]);
    const reply = `Notes${HOSTILE} for auth`;
    expect(pi.runs[0]!.options.task).toBe(task);

    await pi.finish(task, completed(reply));
    await pi.parentReplied();
    await toggleExpansion(pi);

    expect(pi.contexts[0]).toContainEqual(expect.objectContaining({ content: [{ type: "text", text: reply }] }));
    expect(pi.screen()).toMatch(/Notes.* for auth/);
    expect(controlsWritten(pi)).toEqual([]);
  });
});
