import { stat } from "node:fs/promises";
import { join } from "node:path";
import { fauxToolCall, getCurrentTools } from "@earendil-works/pi-ai";
import { expect, it, vi } from "vitest";
import {
  addedRequestText,
  advanceInstructions,
  ALT_DOWN,
  expectBackgroundGuidance,
  providerToolResult,
} from "./support/background-guidance.js";
import { suiteTimeout } from "./support/ownership.js";
import { patient } from "./support/readiness.js";
import { expectReceipt, heldCommand, shellHome, shellSession } from "./support/shell-session.js";
import { within } from "./support/task-lifecycle.js";
import { withPendingWork } from "./support/temp-dir.js";

const managed = "taskcrew_command";

it.each(["explicit background", "Alt+Down", "configured delay"] as const)(
  "guides the model before a managed command and reminds it after an acknowledgement from %s",
  suiteTimeout,
  async (path) => {
    const home = await shellHome({
      commands: { enabled: true, autoBackgroundSeconds: path === "configured delay" ? 1 : "off" },
    });
    const pi = await shellSession(home);
    pi.session.setActiveToolsByName(pi.session.getActiveToolNames().filter((name) => name !== "subagent"));
    const work = heldCommand(home.cwd, "managed", "fs.writeFileSync('managed.started', '');");
    const started = join(home.cwd, "managed.started");
    await pi.prompt();
    await withPendingWork(async (track) => {
      const call = fauxToolCall(
        managed,
        {
          command: work.command,
          ...(path === "configured delay" ? {} : { background: path === "explicit background" }),
        },
        { id: "command" },
      );
      const turn = track(pi.prompt(call), async () => {
        await work.release();
        await pi.close();
      });
      if (path === "Alt+Down") {
        await vi.waitFor(() => (pi.results.length ? undefined : stat(started)), patient);
        expect(pi.results, "a foreground command should still be waiting for Alt+Down").toEqual([]);
        pi.press(ALT_DOWN);
      }
      const result = await pi.result("command");
      expectReceipt(result, 1);
      await vi.waitFor(() => stat(started), patient);
      await within(turn, "the parent reply after the managed command acknowledgement");
      const [before, after] = pi.requests;
      expect(providerToolResult(after!, "command").content).toEqual([{ type: "text", text: result.text }]);
      expect(getCurrentTools(after!.messages)).toEqual(getCurrentTools(before!.messages));
      expectBackgroundGuidance(advanceInstructions(before!, managed), "advance managed command instructions");
      expectBackgroundGuidance(addedRequestText(before!, after!), "post-acknowledgement managed command reminder");
    });
  },
);
