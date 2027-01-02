import { stat } from "node:fs/promises";
import { join } from "node:path";
import { fauxToolCall } from "@earendil-works/pi-ai";
import { expect, it, vi } from "vitest";
import { observeConversation } from "./support/background-conversation.js";
import { deliverQueuedResult, holdParentReply, resumeConfirmation, resumeProbe } from "./support/background-resume.js";
import { suiteTimeout } from "./support/ownership.js";
import { patient } from "./support/readiness.js";
import { backgroundCommandPaths, backgroundCommandSession, shellHome, shellSession } from "./support/shell-session.js";
import { cancelInput, controlTool, expectCancellationRequested } from "./support/task-control.js";
import { withPendingWork } from "./support/temp-dir.js";

it.each(backgroundCommandPaths)(
  "answers synchronously after acknowledging a managed command backgrounded by %s",
  suiteTimeout,
  async (path) => {
    const probe = resumeProbe();
    const { pi, launch } = await backgroundCommandSession(path, {
      eventBus: probe.eventBus,
      after: [probe.observeSettlement],
    });
    await withPendingWork(async (track) => {
      await launch(track);

      expect({
        atSettlement: probe.atSettlement,
        whileIdle: probe.query(pi.session.sessionManager.getSessionId()),
      }).toEqual({
        atSettlement: [resumeConfirmation],
        whileIdle: resumeConfirmation,
      });
    });
  },
);

it.each(["failed", "cancelled"] as const)(
  "confirms resumption for a %s managed command only while its result awaits delivery",
  suiteTimeout,
  async (status) => {
    const home = await shellHome();
    const probe = resumeProbe();
    const observed = observeConversation();
    const pi = await shellSession(home, { eventBus: probe.eventBus, after: [observed.extension] });
    await withPendingWork(async (track) => {
      const { task, release } = await pi.startHeldCommand(
        track,
        "outcome",
        "fs.writeFileSync('outcome.started', '');",
        "process.exitCode = 7;",
      );
      await vi.waitFor(() => stat(join(home.cwd, "outcome.started")), patient);
      const marker = `Command #${task} ${status}`;
      const cancel = fauxToolCall(controlTool, cancelInput(task));
      const parent = await holdParentReply(pi, track, ...(status === "cancelled" ? [cancel] : []));
      if (status === "cancelled") expectCancellationRequested(await pi.result(cancel.id), task);
      else await release();

      const { queued, delivered } = await deliverQueuedResult(pi, parent, observed, marker, probe);
      expect({ queued, delivered }).toEqual({ queued: resumeConfirmation, delivered: [] });
    });
  },
);
