import { expect, it } from "vitest";
import { runAgent } from "../src/runner.js";
import { CANCEL_LIMIT_MS, suiteTimeout } from "./support/ownership.js";
import { agentEnd, assistantEnd, jsonl, sessionHeader, settled } from "./support/pi-events.js";
import { expectGone } from "./support/processes.js";
import { runOptions, runToEnd } from "./support/run-agent.js";
import { standInPi } from "./support/stand-in-pi.js";

const dialogs = [
  { id: "confirm-1", method: "confirm", title: "Continue?", message: "Confirmation needed" },
  { id: "select-1", method: "select", title: "Choose", options: ["Continue", "Stop"] },
  { id: "input-1", method: "input", title: "Name?" },
  { id: "editor-1", method: "editor", title: "Edit", prefill: "Draft" },
];

const updates = [
  { id: "notice", method: "notify", message: "Started", notifyType: "info" },
  { id: "status", method: "setStatus", statusKey: "fixture", statusText: "Working" },
  { id: "widget", method: "setWidget", widgetKey: "fixture", widgetLines: ["Working"] },
  { id: "title", method: "setTitle", title: "Child" },
  { id: "editor-text", method: "set_editor_text", text: "Draft" },
].map((event) => ({ type: "extension_ui_request", ...event }));
const done = jsonl(assistantEnd("done"), agentEnd(), settled());

const expectDialogFailure = (result: Awaited<ReturnType<typeof runAgent>>, agent: string, method: string) => {
  expect(result).toMatchObject({ status: "failed", error: expect.stringContaining(agent) });
  expect(result.error).toMatch(new RegExp(`\\b${method}\\b`, "i"));
};

it.each(dialogs)("stops a child waiting for $method before RPC startup finishes", suiteTimeout, async (dialog) => {
  const child = await standInPi([{ stdout: jsonl({ type: "extension_ui_request", ...dialog }) }, { hang: true }]);
  const deadline = AbortSignal.timeout(CANCEL_LIMIT_MS);
  const options = runOptions(child, { signal: deadline });

  const result = await runAgent(options);

  const { pid, args } = await child.readInvocation();
  expect(args).toContain("rpc");
  await expectGone(pid);
  expectDialogFailure(result, options.agent.name, dialog.method);
  expect(deadline.aborted).toBe(false);
});

it("ignores one-way RPC UI updates and completes the task", suiteTimeout, async () => {
  const result = await runToEnd([{ stdout: jsonl(sessionHeader, ...updates) }, { stdout: done }]);

  expect(result).toMatchObject({ status: "completed", output: "done" });
});

it.each(dialogs)("fails the task when $method requests a reply after RPC startup", suiteTimeout, async (dialog) => {
  const child = await standInPi([
    { stdout: jsonl(sessionHeader, ...updates, { type: "extension_ui_request", ...dialog }) },
    { stdout: done },
  ]);
  const options = runOptions(child);
  const result = await runAgent(options);

  expectDialogFailure(result, options.agent.name, dialog.method);
});
