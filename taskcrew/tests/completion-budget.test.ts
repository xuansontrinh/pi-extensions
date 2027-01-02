import {
  SessionManager,
  type ContextWithSystemEvent,
  type ExtensionAPI,
  type ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { expect, it, onTestFinished, vi } from "vitest";
import { createCommandLogStore } from "../src/command-logs.js";
import { COMMAND_OUTPUT_LIMITS, createCommandOutput } from "../src/command-output.js";
import { createCompletionDelivery } from "../src/completion.js";
import { taskOrigin } from "../src/task-origin.js";
import { describeNumbers, NUMBERS_ENTRY } from "../src/transcript.js";
import { completionControls, messageText, outputControls } from "./support/background-conversation.js";

it("reports all command statuses once even when failures leave no success excerpt budget", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const controller = new AbortController();
  onTestFinished(() => controller.abort());
  const sessionManager = SessionManager.inMemory("/project");
  const beforeLaunch = sessionManager.appendCustomEntry("before-launch");
  const launches = [1, 2, 3, 4].map((number, position) => {
    sessionManager.appendCustomEntry(
      NUMBERS_ENTRY,
      describeNumbers({ replyId: beforeLaunch, position }, [number], true),
    );
    return taskOrigin(sessionManager)!;
  });
  const ctx = { sessionManager, isIdle: () => true } as Partial<ExtensionCommandContext> as ExtensionCommandContext;
  const sendMessage = vi.fn<ExtensionAPI["sendMessage"]>(({ customType, content, display, details }) => {
    sessionManager.appendCustomMessageEntry(customType, content, display, details);
  });
  const on = vi.fn();
  const requestWake = vi.fn<Parameters<typeof createCompletionDelivery>[2]>();
  const { deliver, waiting } = createCompletionDelivery(
    {
      on,
      sendMessage,
      appendEntry: sessionManager.appendCustomEntry.bind(sessionManager),
    } as Partial<ExtensionAPI> as ExtensionAPI,
    controller.signal,
    requestWake,
  );
  const logs = createCommandLogStore(COMMAND_OUTPUT_LIMITS);
  onTestFinished(logs.dispose);

  const controls = completionControls.join("");
  const failure = "Y".repeat(1500 - controls.length);
  for (const [number, status, text] of [
    [1, "completed", "SUCCESS EXCERPT"],
    [2, "cancelled", "PARTIAL EXCERPT"],
    [3, "failed", "X".repeat(1500)],
    [4, "failed", failure + controls],
  ] as const) {
    const capture = createCommandOutput(logs);
    capture.append(text);
    await deliver(ctx, launches[number - 1]!, Promise.resolve({ kind: "shell", number, summary: { status }, capture }));
  }
  await vi.runAllTimersAsync();
  expect(requestWake).toHaveBeenCalledOnce();
  expect(sendMessage).not.toHaveBeenCalled();

  const busy = { ...ctx, isIdle: () => false };
  expect(waiting(ctx)).toBe(false);
  expect(waiting(busy)).toBe(true);
  expect(waiting({ ...busy, sessionManager: SessionManager.inMemory("/project") })).toBe(false);
  sessionManager.branch(beforeLaunch);
  expect(waiting(busy)).toBe(false);
  sessionManager.branch(launches.at(-1)!.entryId);
  expect(waiting(busy)).toBe(true);
  await requestWake.mock.calls[0]![0](ctx);
  expect(waiting(busy)).toBe(false);
  const settled = on.mock.calls.find(([event]) => event === "agent_settled")![1];
  settled(undefined, ctx);
  await vi.runAllTimersAsync();
  expect(requestWake).toHaveBeenCalledOnce();

  expect(sendMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ display: true }), {
    triggerTurn: true,
  });
  const report = messageText(sendMessage.mock.calls[0]![0].content);
  expect(report).toMatch(/#1 completed[^]*#2 cancelled[^]*#3 failed[^]*#4 failed/);
  expect(report).not.toContain("PARTIAL EXCERPT");
  expect(report).toContain("Excerpt truncated");
  expect(report).not.toContain("SUCCESS EXCERPT");
  expect(report).toContain("X".repeat(1500));
  expect(report).toContain(failure);
  expect(report).not.toMatch(outputControls);
  const project = on.mock.calls.find(([event]) => event === "context_with_system")![1];
  const context: ContextWithSystemEvent = {
    type: "context_with_system",
    messages: sessionManager.buildSessionProjection().messages,
  };
  const { messages } = project(context, ctx) as ContextWithSystemEvent;
  const live = messages.find((message) => message.role === "custom")!;
  expect(messageText(live.content)).toContain(failure + controls);
  controller.abort();
  expect(project(context, ctx)).toBeUndefined();
});
