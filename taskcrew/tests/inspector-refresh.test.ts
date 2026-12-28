import { expect, it, vi } from "vitest";
import { readTaskHistory, type ChildHistory } from "../src/history-reader.js";
import type { ToolActivity } from "../src/types.js";
import { inspectTasks } from "./support/activity.js";
import { NOW, taskView } from "./support/inspection.js";

vi.mock("../src/history-reader.js");

const call = (number: number, state: ToolActivity["state"], place = String(number)): ToolActivity => ({
  name: "read",
  number,
  place,
  state,
});

function savesCalls(...calls: ToolActivity[]) {
  const saved: ChildHistory = { state: "complete", calls, messages: [] };
  vi.mocked(readTaskHistory).mockReset().mockResolvedValue(saved);
}

it("saved calls without results are read again only once none runs, and until their results are saved", async () => {
  const reads = async () => {
    screen();
    await Promise.resolve();
    screen();
    return vi.mocked(readTaskHistory).mock.calls.length;
  };
  const view = (...tools: ToolActivity[]) =>
    taskView({ status: "running", history: { file: "/history/child.jsonl", startedAt: NOW }, toolCount: 3, tools });
  savesCalls(call(1, "unfinished"), call(2, "unfinished"));
  const { inspector, screen, press } = inspectTasks([view(call(1, "running"), call(2, "running"))]);
  press("h");
  expect(await reads()).toBe(1);

  inspector.update(view(call(2, "running")));
  expect(await reads()).toBe(1);

  inspector.update(view(call(2, "done")));
  expect(await reads()).toBe(2);
  inspector.update(view(call(2, "done")));
  expect(await reads()).toBe(3);

  // Pi can save that a call made by another tool never finished.
  savesCalls(call(1, "done"), call(2, "done"), call(3, "unfinished", "1/1"));
  inspector.update(view(call(2, "done")));
  expect(await reads()).toBe(1);
  inspector.update(view(call(2, "done")));
  expect(await reads()).toBe(1);
});
