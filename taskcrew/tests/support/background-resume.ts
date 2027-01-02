import { fauxAssistantMessage, type fauxToolCall } from "@earendil-works/pi-ai";
import { createEventBus, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { expect, vi } from "vitest";
import { completionMessages, waitForCompletion, type observeConversation } from "./background-conversation.js";
import { gate, PARENT_REPLY } from "./display.js";
import { patient } from "./readiness.js";
import type { shellSession } from "./shell-session.js";
import { within, type Track } from "./task-lifecycle.js";

type Pi = Awaited<ReturnType<typeof shellSession>>;

export const resumeConfirmation = [[{ willResume: true }]];

export function resumeProbe() {
  const eventBus = createEventBus();
  function query(sessionId: string) {
    const respond = vi.fn();
    eventBus.emit("background:will-resume", { sessionId, respond });
    return [...respond.mock.calls];
  }
  const atSettlement: ReturnType<typeof query>[] = [];
  const observeSettlement: ExtensionFactory = (pi) => {
    pi.on("agent_before_settle", (_event, ctx) => {
      atSettlement.push(query(ctx.sessionManager.getSessionId()));
    });
  };
  return { eventBus, query, observeSettlement, atSettlement };
}

export async function holdParentReply(
  { model, session }: Pick<Pi, "model" | "session">,
  track: Track,
  ...calls: ReturnType<typeof fauxToolCall>[]
) {
  const replying = gate();
  const release = gate();
  model.setResponses([
    ...(calls.length ? [fauxAssistantMessage(calls, { stopReason: "toolUse" })] : []),
    async () => {
      replying.open();
      await release.opened;
      return fauxAssistantMessage(PARENT_REPLY);
    },
    fauxAssistantMessage("Received the background result."),
  ]);
  const turn = track(session.prompt("Continue while the background work settles."), release.open);
  await within(replying.opened, "the parent reply blocking delivery");
  return { release: release.open, turn };
}

export async function waitForDeliveredResult(
  { session }: Pick<Pi, "session">,
  observed: ReturnType<typeof observeConversation>,
  marker: string,
) {
  const request = await waitForCompletion(observed, marker);
  const completions = completionMessages(request, marker);
  expect(completions).toHaveLength(1);
  await within(session.waitForIdle(), "settling the automatic reply");
  return completions[0]!;
}

export async function deliverQueuedResult(
  pi: Pick<Pi, "screen" | "session">,
  parent: Awaited<ReturnType<typeof holdParentReply>>,
  observed: ReturnType<typeof observeConversation>,
  marker: string,
  probe: ReturnType<typeof resumeProbe>,
) {
  await vi.waitFor(
    () => expect(pi.screen()).toContain("Background results · waiting for Pi to finish this turn"),
    patient,
  );
  expect(completionMessages(pi.session.messages, marker)).toEqual([]);
  const sessionId = pi.session.sessionManager.getSessionId();
  const queued = probe.query(sessionId);

  parent.release();
  await within(parent.turn, "the parent turn releasing delivery");
  const completion = await waitForDeliveredResult(pi, observed, marker);
  return { queued, delivered: probe.query(sessionId), completion };
}
