import { join } from "node:path";
import { fauxToolCall } from "@earendil-works/pi-ai";
import { SessionManager, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import {
  addedRequestText,
  advanceInstructions,
  ALT_DOWN,
  expectBackgroundGuidance,
  expectNoBackgroundReminder,
  providerToolResult,
} from "./support/background-guidance.js";
import { completed, globalAgentsDir, holdRuns, waitForStartedTasks, writeAgent } from "./support/delegation.js";
import { rewriteResults, scout } from "./support/display.js";
import { suiteTimeout } from "./support/ownership.js";
import { shellHome, shellSession } from "./support/shell-session.js";
import { within } from "./support/task-lifecycle.js";
import { withPendingWork } from "./support/temp-dir.js";

vi.mock("../src/runner.js");

const assignment = scout("Review the cart.");
const receipt = (tasks: { number: number; status: string }[]) =>
  [{ type: "text", text: JSON.stringify({ background: true, tasks }) }] as const;

async function crewHome(mode: "foreground" | "background", maxConcurrency = 4) {
  const home = await shellHome({ subagentExecution: mode, maxConcurrency });
  await writeAgent(globalAgentsDir(home), "scout");
  return home;
}

it.each(["started in the background", "moved with Alt+Down"] as const)(
  "guides the model before a crew call and reminds it after an acknowledgement for work %s",
  suiteTimeout,
  async (path) => {
    const background = path === "started in the background";
    const pi = await shellSession(await crewHome(background ? "background" : "foreground"));
    const runs = holdRuns();
    await pi.prompt();
    await withPendingWork(async (track) => {
      const turn = track(pi.prompt(fauxToolCall("subagent", { ...assignment, background }, { id: "crew" })), pi.close);
      await waitForStartedTasks(runs, 1);
      runs[0]!.options.onStart?.();
      if (!background) {
        expect(pi.results).toHaveLength(0);
        pi.press(ALT_DOWN);
      }
      await within(turn, "the parent reply after the crew acknowledgement");
      expect(runs[0]!.finished).toBe(false);
      const [before, after] = pi.requests;
      expect(providerToolResult(after!, "crew").content).toEqual(receipt([{ number: 1, status: "running" }]));
      expectBackgroundGuidance(advanceInstructions(before!, "subagent"), "advance crew instructions");
      expectBackgroundGuidance(addedRequestText(before!, after!), "post-acknowledgement crew reminder");
    });
  },
);

it(
  "keeps a moved batch's ordered acknowledgement in one JSON block and saves no extra chat messages",
  suiteTimeout,
  async () => {
    const home = await crewHome("foreground", 1);
    const manager = SessionManager.create(home.cwd, join(home.agentDir, "sessions"));
    const pi = await shellSession(home, { sessionManager: manager });
    const runs = holdRuns();
    const tasks = [assignment, scout("Review billing."), scout("Review checkout.")];
    await pi.prompt();
    const prior = manager.getEntries().length;
    await withPendingWork(async (track) => {
      const turn = track(pi.prompt(fauxToolCall("subagent", { tasks, background: false }, { id: "batch" })), pi.close);
      await waitForStartedTasks(runs, 1);
      runs[0]!.options.onStart?.();
      runs[0]!.finish(completed("Cart review ready."));
      await waitForStartedTasks(runs, 2);
      runs[1]!.options.onStart?.();
      expect(pi.results).toHaveLength(0);
      pi.press(ALT_DOWN);
      await within(turn, "the parent reply while the batch is still running");

      const acknowledgement = receipt([
        { number: 1, status: "completed" },
        { number: 2, status: "running" },
        { number: 3, status: "queued" },
      ]);
      expect(providerToolResult(pi.requests.at(-1)!, "batch").content).toEqual(acknowledgement);
      const saved = SessionManager.open(manager.getSessionFile()!).getEntries().slice(prior);
      expect(saved.filter(({ type }) => type === "custom_message")).toEqual([]);
      const chat = saved.flatMap((entry) => (entry.type === "message" ? [entry.message] : []));
      expect(chat.map(({ role }) => role)).toEqual(["user", "assistant", "toolResult", "assistant"]);
      expect(chat.find(({ role }) => role === "toolResult")).toMatchObject({ content: acknowledgement });
    });
  },
);

const nestedCrew: ExtensionFactory = (api) => {
  api.registerTool({
    name: "review_cart",
    label: "Review cart",
    description: "Delegate a cart review.",
    parameters: { type: "object" },
    async execute(_id, _input, _signal, _update, ctx) {
      const { result, isError } = await ctx.executeTool("subagent", { ...assignment, background: true });
      return { ...result, isError };
    },
  });
};

it.each(["nested", "rewritten", "foreground"] as const)(
  "does not add a direct-delivery reminder for a %s result that looks like an acknowledgement",
  suiteTimeout,
  async (kind) => {
    const background = kind !== "foreground";
    const acknowledgement = receipt([{ number: kind === "rewritten" ? 99 : 1, status: "running" }]);
    const extensions =
      kind === "nested"
        ? [nestedCrew]
        : kind === "rewritten"
          ? [rewriteResults("tool_result", () => acknowledgement[0].text)]
          : [];
    const pi = await shellSession(await crewHome(background ? "background" : "foreground"), { after: extensions });
    const runs = holdRuns();
    await pi.prompt();
    await withPendingWork(async (track) => {
      const call =
        kind === "nested"
          ? fauxToolCall("review_cart", {}, { id: "review" })
          : fauxToolCall("subagent", { ...assignment, background }, { id: "review" });
      const turn = track(pi.prompt(call), pi.close);
      await waitForStartedTasks(runs, 1);
      if (!background) runs[0]!.finish(completed(acknowledgement[0].text));
      await within(turn, "the model request following the result");
      const [before, after] = pi.requests;
      expect(providerToolResult(after!, "review").content).toEqual(acknowledgement);
      expectNoBackgroundReminder(addedRequestText(before!, after!));
    });
  },
);
