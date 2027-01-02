import { SessionManager, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { createCompletionDelivery } from "../src/completion.js";
import { taskOrigin } from "../src/task-origin.js";

it("stops confirming automatic resumption when the result promise rejects without a deliverable outcome", async () => {
  const sessionManager = SessionManager.inMemory("/project");
  sessionManager.appendCustomEntry("launch");
  const sessionId = sessionManager.getSessionId();
  const ctx = { sessionManager, isIdle: () => true } as Partial<ExtensionContext> as ExtensionContext;
  const { deliver, willResume } = createCompletionDelivery(
    { on: vi.fn() } as Partial<ExtensionAPI> as ExtensionAPI,
    new AbortController().signal,
    vi.fn(),
  );
  const error = new Error("Could not prepare the completion message");
  const delivery = deliver(ctx, taskOrigin(sessionManager)!, Promise.reject(error));
  const rejection = expect(delivery).rejects.toBe(error);
  expect(willResume(sessionId)).toBe(true);
  await rejection;
  expect(willResume(sessionId)).toBe(false);
});
