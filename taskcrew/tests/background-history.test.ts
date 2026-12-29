import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { expect, it, onTestFinished, vi } from "vitest";
import subagentExtension from "../index.js";
import { createTaskLifecycle } from "../src/lifecycle.js";
import { createTaskBoard } from "../src/tool.js";
import { lastTaskNumber, savedTasks } from "../src/transcript.js";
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
import { saveChild } from "./support/saved-child.js";
import { within } from "./support/task-lifecycle.js";
import { withPendingWork } from "./support/temp-dir.js";

vi.mock("../src/runner.js");

it("retains opt-in history for members that start before and after a batch is moved", suiteTimeout, async () => {
  const home = await delegationHome({ maxConcurrency: 1, history: { enabled: true, retentionDays: 30 } });
  await writeAgent(globalAgentsDir(home), "scout");
  const sessionManager = SessionManager.create(home.cwd, join(home.agentDir, "sessions"));
  const lifecycle = createTaskLifecycle({ board: createTaskBoard() });
  const model = fauxProvider();
  model.setResponses([
    fauxAssistantMessage(fauxToolCall("subagent", { tasks: [scout("First"), scout("Second")] }), {
      stopReason: "toolUse",
    }),
    fauxAssistantMessage("I can continue."),
  ]);
  const { session } = await createOfflineSession(model, {
    ...home,
    sessionManager,
    extensions: [(pi) => subagentExtension(pi, { lifecycle })],
  });
  onTestFinished(() => session.dispose());
  await session.bindExtensions({ mode: "rpc" });
  const runs = holdRuns();

  await withPendingWork(async (track) => {
    const turn = track(session.prompt("Delegate these checks."), () => lifecycle.shutdown());
    await waitForStartedTasks(runs, 1);
    const first = runs[0]!;
    await saveChild(first.options, fauxAssistantMessage("First private reply"));

    expect(lifecycle.move(1)).toBe(true);
    await within(turn, "the parent turn to end before the batch");
    expect(savedTasks(sessionManager)).toMatchObject([{ id: "1", status: "unknown" }]);
    expect(lastTaskNumber(sessionManager)).toBe(2);
    first.finish(completed("First private reply"));

    await waitForStartedTasks(runs, 2);
    const second = runs[1]!;
    await saveChild(second.options, fauxAssistantMessage("Second private reply"));
    second.finish(completed("Second private reply"));
    await expect(within(lifecycle.wait(2), "the batch's last reply")).resolves.toMatchObject({
      status: "completed",
      output: "Second private reply",
    });
    await vi.waitFor(() => {
      const restored = SessionManager.open(sessionManager.getSessionFile()!);
      expect(savedTasks(restored)).toMatchObject([
        { id: "1", status: "completed", history: { file: expect.any(String) } },
        { id: "2", status: "completed", history: { file: expect.any(String) } },
      ]);
      expect(JSON.stringify(restored.getEntries())).not.toContain("private reply");
    });
  });
});
