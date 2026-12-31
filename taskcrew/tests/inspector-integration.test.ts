import { describe, expect, it, vi } from "vitest";
import { TO_FIRST_TASK } from "./support/activity.js";
import { textOf, toolContext } from "./support/delegation.js";
import {
  KEYS,
  SECRET_THOUGHT,
  finalReviewReplies,
  patient,
  reviewTasks,
  runningReviews,
  scoutSession,
} from "./support/inspection.js";

async function inspectFirstReview() {
  const session = await runningReviews();
  const inspector = await session.pi.openInspector(session.home);
  await inspector.view();
  const list = inspector.screen();
  inspector.press(...TO_FIRST_TASK);
  return { ...session, inspector, list };
}

describe("the inspector in the interactive parent", { timeout: 20_000 }, () => {
  it("has TASKCREW in the heading of its list", async () => {
    const { list } = await inspectFirstReview();

    expect(list).toMatch(/\bTASKCREW\b/);
  });

  it("opens with /taskcrew while tasks run and shows their live activity without private reasoning", async () => {
    const { inspector } = await inspectFirstReview();

    await vi.waitFor(() => {
      const screen = inspector.screen();
      expect(screen).toContain("scout");
      expect(screen).toContain("Review auth");
      expect(screen).toContain("Running");
      expect(screen).toContain("grep");
      expect(screen).toContain("Notes for Review auth");
      expect(screen).toMatch(/\$0\.04/);
    }, patient);
    expect(inspector.screen()).not.toContain(SECRET_THOUGHT);
  });

  it("switches between tasks without mixing their updates", async () => {
    const { inspector } = await inspectFirstReview();
    await vi.waitFor(() => expect(inspector.screen()).toContain("Notes for Review auth"), patient);

    inspector.press(KEYS.left);

    await vi.waitFor(() => expect(inspector.screen()).toContain("Notes for Review billing"), patient);
    expect(inspector.screen()).not.toContain("Notes for Review auth");
    inspector.press(KEYS.right);
    expect(inspector.screen()).toContain("Notes for Review auth");
    expect(inspector.screen()).not.toContain("Notes for Review billing");
  });

  it("shows tasks finishing while it is open and repaints, without changing the call's reply", async () => {
    const { children, call, inspector } = await inspectFirstReview();
    await vi.waitFor(() => expect(inspector.screen()).toContain("Running"), patient);
    const rendersBefore = inspector.requestRender.mock.calls.length;

    await children.release();

    await vi.waitFor(() => {
      expect(inspector.screen()).toContain("Completed");
      expect(inspector.screen()).toContain("Final notes for Review auth");
    }, patient);
    expect(inspector.requestRender.mock.calls.length).toBeGreaterThan(rendersBefore);
    expect(JSON.parse(textOf(await call))).toEqual(finalReviewReplies);
  });

  it("closes on Escape without cancelling, steering or restarting any task", async () => {
    const { children, cancel, call, inspector } = await inspectFirstReview();
    inspector.press(KEYS.right, KEYS.left, KEYS.down, "x");
    expect(inspector.screen()).toMatch(/^Cancel #2\b/m);
    inspector.press(KEYS.escape);
    expect(inspector.screen()).not.toMatch(/^Cancel #2\b/m);
    expect(inspector.closed()).toBe(false);
    inspector.press(KEYS.escape);
    expect(inspector.screen()).toContain("Newest first");

    inspector.press(KEYS.escape);

    await vi.waitFor(() => expect(inspector.closed()).toBe(true), patient);
    await inspector.handled;
    expect(cancel.signal.aborted).toBe(false);
    await children.release();
    expect(JSON.parse(textOf(await call))).toEqual(finalReviewReplies);
    expect(children.launches().sort()).toEqual(["Review auth", "Review billing"]);
  });

  it("closes the view on session shutdown", async () => {
    const { home, pi, call } = await runningReviews();
    const inspector = await pi.openInspector(home);
    await inspector.view();

    await pi.emit("session_shutdown", { reason: "quit" });

    await vi.waitFor(() => expect(inspector.closed()).toBe(true), patient);
    await inspector.handled;
    await call.catch(() => undefined);
  });
});

describe("delegation without a terminal interface", () => {
  it("runs and returns replies with no UI available", async () => {
    const { home, pi } = await scoutSession({ released: true });

    const result = await pi.execute(reviewTasks, toolContext(home.cwd, { ui: undefined as never }));

    expect(JSON.parse(textOf(result))).toEqual(finalReviewReplies);
  });

  it("opens no view when there is no UI", async () => {
    const { home, pi } = await scoutSession();

    const inspector = await pi.openInspector(home, false);
    await inspector.handled;

    expect(inspector.custom).not.toHaveBeenCalled();
  });
});
