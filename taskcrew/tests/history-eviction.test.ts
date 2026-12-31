import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { dispatchRuns, ENTER, progressOf, toolEnd, toolStart } from "./support/activity.js";
import { completed, type HeldRun } from "./support/delegation.js";
import { answerTo, openSavedPi, rewriteResults, scout } from "./support/display.js";
import { closeView, numbersIn, openList, openTask, press } from "./support/history-view.js";
import { KEYS } from "./support/inspection.js";
import { resultFor, saveChild } from "./support/saved-child.js";
import { writeFileIn } from "./support/temp-dir.js";

vi.mock("../src/runner.js");

const newerTasks = { tasks: Array.from({ length: 100 }, (_, index) => scout(`Check part ${index + 1}`)) };
const REPLACEMENT = "Redacted by another extension";
const redactFirst = rewriteResults("tool_result", (text) => (text === answerTo("Review auth") ? REPLACEMENT : text));
/** The position among the tasks is the only thing that a newer task changes. */
const withoutPosition = (screen: string) => screen.replace(/ +Task \d+ of \d+/, "");

async function openWithRoom({ history }: { history: boolean }) {
  const { pi, resume } = await openSavedPi({ extensions: [redactFirst] });
  const settings = {
    maxBatchSize: 100,
    maxConcurrency: 101,
    history: { enabled: history },
    subagentExecution: "foreground",
  };
  await writeFileIn(getAgentDir(), "taskcrew/settings.json", JSON.stringify(settings));
  return { pi, resume };
}

/** Makes one call, of which both the parent and the saved session know. */
async function readFileIn({ options }: HeldRun) {
  const args = { path: "/work/auth.ts" };
  options.onProgress!(progressOf(toolStart("call", "read", args), toolEnd("call", "read", "The file.")));
  await saveChild(
    options,
    fauxAssistantMessage(fauxToolCall("read", args, { id: "call" }), { stopReason: "toolUse" }),
    resultFor("call", "read", { content: [{ type: "text", text: "The file." }] }),
    fauxAssistantMessage("Done."),
  );
}

describe("a task that 100 newer ones push off the board while /taskcrew is open", { timeout: 40_000 }, () => {
  it("stays selected where the user was reading, and is still in the list with its calls", async () => {
    const { pi } = await openWithRoom({ history: true });
    await pi.delegate([scout("Review auth")]);
    await readFileIn(pi.runs[0]!);
    // Longer than what the board keeps of a reply.
    const reply = Array.from({ length: 6000 }, (_, index) => `line-${10_000 + index}`).join("\n");
    await pi.finish("Review auth", completed(reply));
    await pi.parentReplied();
    await openTask(pi, 1);
    const before = await press(pi, KEYS.pageUp, KEYS.pageUp);
    expect(before).toContain("Read auth.ts");
    expect(before).not.toContain("line-15999");

    await pi.delegate([newerTasks], 101);
    dispatchRuns(pi);

    const after = await press(pi);
    expect(after).toContain("Task 101 of 101 · #1");
    expect(withoutPosition(after)).toBe(withoutPosition(before));
    expect(await press(pi, ENTER)).toContain("The file.");
    const list = await press(pi, "l");
    expect(list).toMatch(/Current run · 100\b.*Session · 101\b/);
    expect(list).toMatch(/^› #1 +✓ Completed\b.*\b1 call\b/m);
    await closeView(pi);
    expect(await openTask(pi, 101)).toContain("▶ Running");
  });

  it("leaves the view if it ran with history off", async () => {
    const { pi } = await openWithRoom({ history: false });
    await pi.delegate([scout("Review auth")]);
    await pi.finish("Review auth");
    await pi.parentReplied();
    await openTask(pi, 1);

    await pi.delegate([newerTasks], 101);

    expect(await press(pi)).toContain("Task 100 of 100 · #2");
  });

  it("keeps its outcome before Pi has saved it, and then shows what replaced its reply", async () => {
    const { pi, resume } = await openWithRoom({ history: true });
    await pi.delegate([scout("Review auth"), newerTasks], 101);
    await openList(pi);
    await press(pi, ...Array<string>(100).fill(KEYS.down), ENTER);
    await readFileIn(pi.runs[0]!);

    await pi.finish("Review auth");

    async function expectOutcome(reply: string) {
      const screens = [await press(pi)];
      await closeView(pi);
      await openList(pi);
      screens.push(await press(pi, "\t", ...Array<string>(100).fill(KEYS.down), ENTER));
      for (const screen of screens) {
        expect(screen).toMatch(/#1\b/);
        expect(screen).toContain("✓ Completed");
        expect(screen).toContain(reply);
      }
    }
    await expectOutcome(answerTo("Review auth"));
    pi.runs.slice(1).forEach((run) => run.finish(completed("Checked.")));
    await pi.parentReplied();
    await expectOutcome(REPLACEMENT);

    const resumed = await resume();
    expect(numbersIn(await openList(resumed))).toEqual(["#1"]);
    expect(await openTask(resumed, 1)).toContain(REPLACEMENT);
  });
});
