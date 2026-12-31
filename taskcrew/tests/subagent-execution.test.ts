import { fauxToolCall } from "@earendil-works/pi-ai";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { advanceInstructions, ALT_DOWN } from "./support/background-guidance.js";
import { completed, holdRuns, waitForStartedTasks } from "./support/delegation.js";
import { finalReviewReplies, KEYS, reviewTasks, scoutHome } from "./support/inspection.js";
import { suiteTimeout } from "./support/ownership.js";
import { patient } from "./support/readiness.js";
import { writeSettings } from "./support/settings.js";
import { expectReceipt, shellSession } from "./support/shell-session.js";
import { within } from "./support/task-lifecycle.js";
import { withPendingWork } from "./support/temp-dir.js";

vi.mock("../src/runner.js");

const nestedCrew: ExtensionFactory = (api) => {
  api.registerTool({
    name: "review_cart",
    label: "Review cart",
    description: "Delegate a cart review.",
    parameters: { type: "object" },
    async execute(_id, input, signal, _update, ctx) {
      const { result, isError } = await ctx.executeTool("subagent", input, signal ? { signal } : undefined);
      return { ...result, isError };
    },
  });
};

type Execution = "background" | "foreground";

async function crewSession(subagentExecution: Execution, after: ExtensionFactory[] = []) {
  const home = await scoutHome();
  await writeSettings(home.agentDir, { subagentExecution });
  return shellSession(home, { after });
}

const [single] = reviewTasks.tasks;
const callShapes = [
  { shape: "single", params: single!, replies: finalReviewReplies.slice(0, 1) },
  { shape: "batch", params: reviewTasks, replies: finalReviewReplies },
];

async function expectCrewCall(
  preference: Execution,
  { shape, params, replies }: (typeof callShapes)[number],
  background: boolean | undefined,
  nested: boolean,
) {
  const pi = await crewSession(preference, nested ? [nestedCrew] : []);
  const runs = holdRuns();
  const call = { ...params, ...(background === undefined ? {} : { background }) };
  const expectedMode = (nested ? background === true : preference === "background") ? "background" : "foreground";
  await withPendingWork(async (track) => {
    const turn = track(pi.prompt(fauxToolCall(nested ? "review_cart" : "subagent", call, { id: "review" })), pi.close);
    await waitForStartedTasks(runs, replies.length);
    for (const run of runs) run.options.onStart?.();
    const members = replies.map((_, index) => pi.lifecycle.inspect(index + 1));
    for (const [index, member] of members.entries()) {
      expect.soft(member, `${shape} member ${index + 1}, background: ${background}`).toMatchObject({
        mode: expectedMode,
        status: "running",
      });
    }
    if (members.some((member) => member?.mode !== expectedMode)) return;

    if (expectedMode === "background") {
      await within(turn, "the parent reply while crew members are still running");
      const result = await pi.result("review");
      expect(result.isError).toBe(false);
      const receipt = JSON.parse(result.text);
      expect(receipt).toMatchObject({
        background: true,
        tasks: replies.map((_, index) => ({ number: index + 1, status: expect.stringMatching(/^(queued|running)$/) })),
      });
      expect(runs.map(({ finished }) => finished)).toEqual(replies.map(() => false));
    } else {
      for (const [index, { output }] of replies.entries()) {
        expect(pi.results).toHaveLength(0);
        runs[index]!.finish(completed(output));
        await within(pi.lifecycle.wait(index + 1), `crew member ${index + 1} finishing`);
      }
      await within(turn, "the parent reply after all crew members finish");
      const result = await pi.result("review");
      expect(result.isError).toBe(false);
      expect(shape === "single" ? result.text : JSON.parse(result.text)).toEqual(
        shape === "single" ? replies[0]!.output : replies,
      );
    }
  });
}

for (const preference of ["background", "foreground"] as const) {
  it.each(callShapes)(
    `starts direct $shape calls in ${preference} regardless of the background flag`,
    suiteTimeout,
    async (call) => {
      for (const background of [preference === "foreground", undefined, preference === "background"]) {
        await expectCrewCall(preference, call, background, false);
      }
    },
  );

  it.each(callShapes)(
    `obeys the background flag on nested $shape calls under the ${preference} preference`,
    suiteTimeout,
    async (call) => {
      for (const background of [undefined, false, true]) {
        await expectCrewCall(preference, call, background, true);
      }
    },
  );
}

it(
  "tells the model that the user's crew member execution preference takes precedence over its flag",
  suiteTimeout,
  async () => {
    const pi = await crewSession("foreground");
    await pi.prompt();

    const instructions = advanceInstructions(pi.requests[0]!, "subagent").replace(/\s+/g, " ");
    const guidance = {
      "direct calls": /\bdirect\b/i,
      "user's execution choice":
        /\b(?:user|crew member execution)\b[^.!?]{0,80}\b(?:setting|preference|choice|select\w*)\b/i,
      "the flag does not control direct execution":
        /\bbackground\b[^.!?]{0,100}\b(?:ignor\w*|not (?:control|override|determine)|doesn.t (?:control|override|determine)|only (?:applies|affects|controls))\b|\b(?:ignor\w*|regardless of|overrid\w*|takes precedence over)\b[^.!?]{0,100}\b(?:background|flag)\b/i,
    };
    expect(
      Object.entries(guidance)
        .filter(([, pattern]) => !pattern.test(instructions))
        .map(([meaning]) => meaning),
    ).toEqual([]);
  },
);

it.each([
  { surface: "Alt+Down", background: false },
  { surface: "inspector", background: false },
  { surface: "Alt+Down", background: true },
  { surface: "inspector", background: true },
] as const)(
  "moves a crew member started in the foreground with $surface (background: $background)",
  suiteTimeout,
  async ({ surface, background }) => {
    const pi = await crewSession("foreground");
    const runs = holdRuns();
    await withPendingWork(async (track) => {
      const turn = track(pi.prompt(fauxToolCall("subagent", { ...single!, background }, { id: "review" })), pi.close);
      await waitForStartedTasks(runs, 1);
      runs[0]!.options.onStart?.();
      expect(pi.lifecycle.inspect(1)).toMatchObject({ mode: "foreground", status: "running" });
      expect(pi.results).toHaveLength(0);

      if (surface === "Alt+Down") pi.press(ALT_DOWN);
      else {
        const inspector = track(pi.session.prompt("/taskcrew"), pi.close);
        await vi.waitFor(() => expect(pi.screen()).toMatch(/\bB Background #1\b/), patient);
        pi.press("b");
        await vi.waitFor(() => expect(pi.lifecycle.inspect(1)).toMatchObject({ mode: "background" }), patient);
        pi.press(KEYS.escape);
        await within(inspector, "closing the inspector");
      }

      expectReceipt(await pi.result("review"), 1);
      await within(turn, "the parent reply after moving the crew member");
      expect(runs).toHaveLength(1);
      expect(runs[0]!.finished).toBe(false);
      expect(runs[0]!.options.signal?.aborted).toBe(false);
    });
  },
);
