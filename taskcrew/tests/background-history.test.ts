import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { expect, it, onTestFinished, vi } from "vitest";
import subagentExtension from "../index.js";
import { createTaskLifecycle } from "../src/lifecycle.js";
import { createTaskBoard } from "../src/tool.js";
import { COMPLETION_MESSAGE, lastTaskNumber, savedTasks } from "../src/transcript.js";
import {
  completed,
  delegationHome,
  holdRuns,
  waitForStartedTasks,
  writeAgent,
  globalAgentsDir,
} from "./support/delegation.js";
import { createOfflineSession, scout } from "./support/display.js";
import { suiteTimeout } from "./support/ownership.js";
import { resultFor, saveChild } from "./support/saved-child.js";
import { within } from "./support/task-lifecycle.js";
import { withPendingWork } from "./support/temp-dir.js";

vi.mock("../src/runner.js");

it("retains opt-in history on the originating branch when a moved batch finishes elsewhere", suiteTimeout, async () => {
  const home = await delegationHome({
    maxConcurrency: 1,
    subagentExecution: "foreground",
    history: { enabled: true, retentionDays: 30 },
  });
  await writeAgent(globalAgentsDir(home), "scout");
  const sessionManager = SessionManager.create(home.cwd, join(home.agentDir, "sessions"));
  const lifecycle = createTaskLifecycle({ board: createTaskBoard() });
  const model = fauxProvider();
  model.setResponses([
    fauxAssistantMessage(fauxToolCall("subagent", { tasks: [scout("First"), scout("Second")] }), {
      stopReason: "toolUse",
    }),
    fauxAssistantMessage("I can continue."),
    fauxAssistantMessage("The completed checks are available."),
  ]);
  const { session } = await createOfflineSession(model, {
    ...home,
    sessionManager,
    extensions: [(pi) => subagentExtension(pi, { lifecycle })],
  });
  onTestFinished(() => session.dispose());
  await session.bindExtensions({ mode: "rpc" });
  const common = sessionManager.getLeafId()!;
  const runs = holdRuns();

  await withPendingWork(async (track) => {
    const turn = track(session.prompt("Delegate these checks."), () => lifecycle.shutdown());
    await waitForStartedTasks(runs, 1);
    const first = runs[0]!;
    await saveChild(
      first.options,
      resultFor("child-read", "read", { content: [{ type: "text", text: "private child activity" }] }),
      fauxAssistantMessage("First final reply"),
    );

    expect(lifecycle.move(1)).toBe(true);
    await within(turn, "the parent turn to end before the batch");
    expect(savedTasks(sessionManager)).toMatchObject([{ id: "1", status: "unknown", mode: "background" }]);
    expect(lastTaskNumber(sessionManager)).toBe(2);
    const origin = sessionManager.getLeafId()!;
    await session.navigateTree(common);
    first.finish(completed("First final reply"));

    await waitForStartedTasks(runs, 2);
    const second = runs[1]!;
    await saveChild(second.options, fauxAssistantMessage("Second final reply"));
    second.finish(completed("Second final reply"));
    await expect(within(lifecycle.wait(2), "the batch's last reply")).resolves.toMatchObject({
      status: "completed",
      output: "Second final reply",
    });
    expect(savedTasks(sessionManager)).toEqual([]);
    await session.navigateTree(origin);
    await vi.waitFor(() => {
      const restored = SessionManager.open(sessionManager.getSessionFile()!);
      expect(savedTasks(restored)).toMatchObject([
        {
          id: "1",
          status: "completed",
          mode: "background",
          output: "First final reply",
          history: { file: expect.any(String) },
        },
        {
          id: "2",
          status: "completed",
          mode: "background",
          output: "Second final reply",
          history: { file: expect.any(String) },
        },
      ]);
      const entries = restored.getEntries();
      expect(JSON.stringify(entries)).not.toContain("private child activity");
      const isCompletion = (entry: (typeof entries)[number]) =>
        entry.type === "custom_message" && entry.customType === COMPLETION_MESSAGE;
      expect(entries.filter(isCompletion)).toHaveLength(1);
      expect(JSON.stringify(entries.filter((entry) => !isCompletion(entry)))).not.toContain("final reply");
    });
    await within(session.waitForIdle(), "settling the background result reply");
  });
});
