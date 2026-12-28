import { readFile, writeFile } from "node:fs/promises";
import { expect, it, vi } from "vitest";
import { renderCall } from "../src/renderer.js";
import { openPiRunning, openSavedPi, scout, type Pi } from "./support/display.js";
import { withUnreadable } from "./support/outcomes.js";

vi.mock("../src/runner.js");

const request = { agent: "scout", title: "Check auth", task: "Review auth" };
const notCallable = { toString: "text" };

it.each([
  ["throws when it is read", withUnreadable(request, "title")],
  ["cannot be turned into text", { ...request, title: notCallable }],
])("the label of a call has the number of a task whose title %s", (_name, damaged) => {
  const args = { tasks: [damaged, request] };

  expect(renderCall(args, { expanded: false, numbers: [3, 4] })).toEqual([
    "Crew member scout #3",
    "Crew member scout — Check auth",
  ]);
  expect(renderCall(args, { expanded: true, numbers: [3, 4] })).toEqual([
    "Crew member scout #3",
    "  Review auth",
    "Crew member scout — Check auth",
    "  Review auth",
  ]);
});

it("the label of a call leaves open which agent and instructions it has if these cannot be read", () => {
  const args = withUnreadable({ ...request, task: notCallable }, "agent");

  expect(renderCall(args, { expanded: true })).toEqual(["Crew member … — Check auth", "  …"]);
});

it("the updates that Pi passes on name the tool that a task uses, but not the file that the board shows", async () => {
  const updates: unknown[] = [];
  const pi = await openPiRunning([scout("Review auth")], {
    extensions: [
      (api) => {
        api.on("tool_execution_update", ({ partialResult }) => void updates.push(partialResult));
      },
    ],
  });

  pi.runs[0]!.options.onProgress!({
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 },
    output: "",
    tools: [{ name: "read", state: "running", label: "Read login.ts", args: "path: login.ts" }],
  });
  await pi.settle();

  expect((await pi.panes()).live).toContain("Read login.ts");
  expect(updates.at(-1)).toMatchObject({ content: [{ text: expect.stringContaining("read") }] });
  expect(JSON.stringify(updates)).not.toContain("login.ts");
});

it("a task keeps its number for good if Pi is killed while the task runs", async () => {
  const { pi, file, resume } = await openSavedPi();
  await pi.delegate([scout("Review auth")]);
  const saved = await readFile(file);
  await pi.close();
  await writeFile(file, saved);

  const resumed = await resume();
  const labels = async (shown: Pi) => (await shown.panes()).conversation.match(/Crew member .*/g);
  expect(await labels(resumed)).toEqual(["Crew member scout #1"]);

  await resumed.delegate([scout("Review billing")]);
  expect(await labels(resumed)).toEqual(["Crew member scout #1", "Crew member scout #2"]);

  resumed.command("/taskcrew");
  await resumed.settle();
  expect(resumed.screen()).toContain("Task 1 of 1 · #2");
});
