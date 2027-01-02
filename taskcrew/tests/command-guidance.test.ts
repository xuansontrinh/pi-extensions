import { getCurrentTools } from "@earendil-works/pi-ai";
import { expect, it } from "vitest";
import {
  addedRequestText,
  expectAdvanceBackgroundGuidance,
  expectBackgroundGuidance,
  providerToolResult,
} from "./support/background-guidance.js";
import { suiteTimeout } from "./support/ownership.js";
import { backgroundCommandPaths, backgroundCommandSession } from "./support/shell-session.js";
import { withPendingWork } from "./support/temp-dir.js";

it.each(backgroundCommandPaths)(
  "guides the model before a managed command and reminds it after an acknowledgement from %s",
  suiteTimeout,
  async (path) => {
    const { pi, launch } = await backgroundCommandSession(path);
    pi.session.setActiveToolsByName(pi.session.getActiveToolNames().filter((name) => name !== "subagent"));
    await pi.prompt();
    await withPendingWork(async (track) => {
      const { id, result } = await launch(track, 1);
      const [before, after] = pi.requests;
      expect(providerToolResult(after!, id).content).toEqual([{ type: "text", text: result.text }]);
      expect(getCurrentTools(after!.messages)).toEqual(getCurrentTools(before!.messages));
      expectAdvanceBackgroundGuidance(before!, "taskcrew_command");
      expectBackgroundGuidance(addedRequestText(before!, after!), "post-acknowledgement managed command reminder");
    });
  },
);
