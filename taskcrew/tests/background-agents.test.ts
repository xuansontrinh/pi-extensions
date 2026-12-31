import { setImmediate as nextTurn } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { parseArgs, SessionManager } from "@earendil-works/pi-coding-agent";
import { expect, it, onTestFinished, vi } from "vitest";
import subagentExtension from "../index.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import { createTaskLifecycle } from "../src/lifecycle.js";
import { runAgent } from "../src/runner.js";
import { createTaskBoard } from "../src/tool.js";
import {
  answerRuns,
  callTool,
  completed,
  delegationHome,
  globalAgentsDir,
  holdRuns,
  loadExtension,
  managedCrewSession,
  saveProjectTrust,
  sessionTool,
  startedTasks,
  textOf,
  toolContext,
  waitForStartedTasks,
  writeAgent,
  writeProjectAgent,
} from "./support/delegation.js";
import { createOfflineSession, gate, scout } from "./support/display.js";
import { scoutHome } from "./support/inspection.js";
import { suiteTimeout } from "./support/ownership.js";
import { agentEnd, assistantEnd, jsonl, sessionHeader, settled } from "./support/pi-events.js";
import { standInPi } from "./support/stand-in-pi.js";
import { within } from "./support/task-lifecycle.js";
import { withPendingWork, writeFileIn } from "./support/temp-dir.js";

vi.mock("../src/runner.js");

it("exposes a call-level boolean and tells the model to wait for prerequisite replies", async () => {
  const { properties } = (await loadExtension()).tool.parameters;
  expect.soft(properties.background).toMatchObject({ type: "boolean" });
  expect(properties.tasks?.items?.properties).not.toHaveProperty("background");

  const home = await delegationHome();
  const model = fauxProvider();
  const instructions = vi.fn<(text: string) => void>();
  model.setResponses([
    ({ messages }) => {
      const system = messages.flatMap((message) => {
        if (message.role !== "system") return [];
        const { content, sections, toolsAdded } = message;
        return [
          typeof content === "string" ? content : content.map(({ text }) => text).join("\n"),
          ...Object.values(sections ?? {}),
          JSON.stringify(toolsAdded?.find(({ name }) => name === "subagent")),
        ];
      });
      instructions(system.join("\n"));
      return fauxAssistantMessage("Ready.");
    },
  ]);
  const { session } = await createOfflineSession(model, {
    ...home,
    sessionManager: SessionManager.inMemory(home.cwd),
    extensions: [subagentExtension],
  });
  onTestFinished(() => session.dispose());
  await session.prompt("What can you delegate?");
  expect(instructions).toHaveBeenCalledOnce();
  const guidance = instructions.mock.calls[0]![0];
  expect(/subagent/i.test(guidance), "the model receives the subagent tool").toBe(true);
  expect(/background/i.test(guidance), "the model is told about background delegation").toBe(true);
  expect(
    /(?:prerequisite|depend\w*).{0,180}(?:wait|foreground|final repl)|(?:wait|foreground|final repl).{0,180}(?:prerequisite|depend\w*)/is.test(
      guidance,
    ),
    "the model is told to wait for prerequisite replies",
  ).toBe(true);
});

const foregroundReply = '  {"finding":"ready"}\n';
const foregroundBatch = { tasks: [scout("Foreground A"), scout("Foreground B")] };
const foregroundBatchResult = foregroundBatch.tasks.map(({ agent, task }) => ({
  agent,
  status: "completed",
  output: `${foregroundReply}${task}`,
}));

it("returns final replies in input order with Foreground selected", async () => {
  const { tool, ctx } = await managedCrewSession(await scoutHome({ subagentExecution: "foreground" }));
  answerRuns(({ task }) => completed(`${foregroundReply}${task}`));

  const result = await callTool(tool, { ...foregroundBatch, background: false }, ctx);

  expect(JSON.parse(textOf(result))).toEqual(foregroundBatchResult);
});

it.each([
  {
    shape: "a single task",
    foreground: scout("Foreground"),
    foregroundReplies: [foregroundReply],
    expected: foregroundReply,
    background: scout("Background"),
    replies: ["Background reply"],
  },
  {
    shape: "a parallel batch",
    foreground: foregroundBatch,
    foregroundReplies: foregroundBatchResult.map(({ output }) => output),
    expected: JSON.stringify(foregroundBatchResult),
    background: { tasks: [scout("Background A"), scout("Background B")] },
    replies: ["First background reply", "Second background reply"],
  },
])(
  "acknowledges $shape without returning its prerequisite replies or releasing foreground calls",
  suiteTimeout,
  async ({ foreground, foregroundReplies, expected, background, replies }) => {
    const foregroundCount = foregroundReplies.length;
    const home = await scoutHome();
    const lifecycle = createTaskLifecycle({ board: createTaskBoard() });
    const config = { ...DEFAULT_CONFIG, maxConcurrency: 1 };
    const tool = sessionTool(home, { ...config, subagentExecution: "foreground" }, lifecycle);
    const ctx = toolContext(home.cwd);
    const runs = holdRuns();
    const caller = new AbortController();

    await withPendingWork(async (track) => {
      const returned = vi.fn(textOf);
      const foregroundResponse = track(callTool(tool, foreground, ctx, caller.signal).then(returned), () =>
        caller.abort(),
      );
      await waitForStartedTasks(runs, 1);
      tool.configure({ ...config, subagentExecution: "background" });
      const receipt = callTool(tool, background, ctx, caller.signal);
      const numbers = replies.map((_, index) => foregroundCount + index + 1);
      const finished = vi.fn();
      const finals = track(
        receipt.then(async () => {
          const results = await within(
            Promise.all(numbers.map((number) => lifecycle.wait(number))),
            "the background replies",
          );
          finished();
          return results;
        }),
        () => lifecycle.shutdown(),
      );
      expect(
        JSON.parse(textOf(await within(receipt, "an acknowledgement while the foreground still owns the slot"))),
      ).toEqual({
        background: true,
        tasks: numbers.map((number) => ({ number, status: "queued" })),
      });
      expect(returned).not.toHaveBeenCalled();
      await nextTurn();
      expect(finished).not.toHaveBeenCalled();

      for (const [index, reply] of foregroundReplies.entries()) {
        await waitForStartedTasks(runs, index + 1);
        expect(returned).not.toHaveBeenCalled();
        runs[index]!.finish(completed(reply));
      }
      expect(await foregroundResponse).toBe(expected);
      for (const [index, reply] of replies.entries()) {
        await waitForStartedTasks(runs, foregroundCount + index + 1);
        runs[foregroundCount + index]!.finish(completed(reply));
      }
      expect(await finals).toMatchObject(replies.map((reply) => completed(reply)));
    });
  },
);

it(
  "does not start any member before approval or let a move turn a pending or denied batch into work",
  suiteTimeout,
  async () => {
    const home = await delegationHome();
    await writeAgent(globalAgentsDir(home), "scout");
    await writeProjectAgent(home, "local");
    const deny = gate();
    const approve = gate();
    const askedToDeny = gate();
    const askedToApprove = gate();
    const confirm = vi
      .fn<() => Promise<boolean>>()
      .mockImplementationOnce(async () => {
        askedToDeny.open();
        await deny.opened;
        return false;
      })
      .mockImplementationOnce(async () => {
        askedToApprove.open();
        await approve.opened;
        return true;
      });
    const { tool, ctx, lifecycle } = await managedCrewSession(
      home,
      toolContext(home.cwd, { hasUI: true, ui: { confirm } }),
    );
    const runs = holdRuns();
    const request = { background: true, tasks: [scout("Global member"), { agent: "local", task: "Project member" }] };
    const caller = new AbortController();

    await withPendingWork(async (track) => {
      const deniedReceipt = vi.fn(textOf);
      const denied = track(
        expect(callTool(tool, request, ctx, caller.signal).then(deniedReceipt)).rejects.toThrow(
          /project|approv|declin/i,
        ),
        () => {
          deny.open();
          caller.abort();
        },
      );
      await within(Promise.race([askedToDeny.opened, denied]), "the pending trust prompt");
      expect(confirm).toHaveBeenCalledOnce();
      await within(Promise.resolve(lifecycle.move(1)), "the move attempted during approval");
      expect(startedTasks(runs)).toEqual([]);
      expect(deniedReceipt).not.toHaveBeenCalled();
      deny.open();
      await within(denied, "the trust denial");
      await within(Promise.resolve(lifecycle.move(1)), "the move attempted after denial");
      expect(startedTasks(runs)).toEqual([]);

      const received = vi.fn(textOf);
      const approved = track(callTool(tool, request, ctx, caller.signal).then(received), () => {
        caller.abort();
        approve.open();
      });
      await within(Promise.race([askedToApprove.opened, approved]), "the next trust prompt");
      expect(confirm).toHaveBeenCalledTimes(2);
      expect(startedTasks(runs)).toEqual([]);
      expect(received).not.toHaveBeenCalled();
      approve.open();
      const active = { number: expect.any(Number), status: expect.stringMatching(/^(queued|running)$/) };
      expect(JSON.parse(await within(approved, "the approved batch's acknowledgement"))).toMatchObject({
        background: true,
        tasks: [active, active],
      });
      await waitForStartedTasks(runs, 2);
      expect(startedTasks(runs)).toEqual(["Global member", "Project member"]);
      expect(confirm).toHaveBeenCalledTimes(2);
      runs.forEach((run) => run.finish(completed(run.options.task)));
    });
  },
);

it(
  "launches a background crew member with its required extension, profile tools and the parent's trust restriction",
  suiteTimeout,
  async () => {
    const home = await delegationHome();
    vi.stubEnv("PI_OFFLINE", "1");
    await saveProjectTrust(home, JSON.stringify({ [home.cwd]: true }));
    const agentDir = globalAgentsDir(home);
    const guard = await writeFileIn(agentDir, "guard.mjs", "export default () => {};");
    await writeAgent(agentDir, "scout", ['extensions: ["./guard.mjs"]', "tools: read"]);
    const child = await standInPi([
      { stdout: jsonl(sessionHeader, assistantEnd("Reply from guarded crew member"), agentEnd(), settled()) },
    ]);
    const runner = await vi.importActual<typeof import("../src/runner.js")>("../src/runner.js");
    vi.mocked(runAgent).mockImplementation((options) => runner.runAgent({ ...options, pi: child.pi }));
    const { tool, ctx, lifecycle } = await managedCrewSession(
      home,
      toolContext(home.cwd, { isProjectTrusted: () => false }),
    );
    const caller = new AbortController();

    await withPendingWork(async (track) => {
      const response = track(callTool(tool, { ...scout("Inspect a file"), background: true }, ctx, caller.signal), () =>
        caller.abort(),
      );
      expect(JSON.parse(textOf(await within(response, "the guarded task's acknowledgement")))).toMatchObject({
        background: true,
        tasks: [{ number: 1 }],
      });
      await expect(within(lifecycle.wait(1), "the guarded task's reply")).resolves.toMatchObject({
        status: "completed",
        output: "Reply from guarded crew member",
      });
      expect(parseArgs((await child.readInvocation()).args)).toMatchObject({
        noExtensions: true,
        extensions: [fileURLToPath(new URL("../src/instruction-receiver.ts", import.meta.url)), guard],
        tools: ["read"],
        projectTrustOverride: false,
      });
    });
  },
);
