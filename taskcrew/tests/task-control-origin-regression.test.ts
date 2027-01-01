import { fauxToolCall } from "@earendil-works/pi-ai";
import { expect, it, vi } from "vitest";
import { holdRuns, nestedCrew, reviewCartTool } from "./support/delegation.js";
import { scout } from "./support/display.js";
import { scoutHome } from "./support/inspection.js";
import { suiteTimeout } from "./support/ownership.js";
import { expectReceipt, heldCommand, nestedCalls, shellHome, shellSession } from "./support/shell-session.js";
import { trackWithin, within } from "./support/task-lifecycle.js";
import { withPendingWork } from "./support/temp-dir.js";

vi.mock("../src/runner.js");

it.each([
  { kind: "crew", sibling: "none" },
  { kind: "command", sibling: "none" },
  { kind: "crew", sibling: "valid" },
  { kind: "crew", sibling: "invalid duplicate" },
] as const)(
  "does not grant cancellation authority over a nested $kind with an empty parent ID (matching sibling: $sibling)",
  suiteTimeout,
  async ({ kind, sibling }) => {
    const home = kind === "crew" ? await scoutHome() : await shellHome();
    const pi = await shellSession(home, { after: [nestedCrew, nestedCalls] });
    await withPendingWork(async (track) => {
      if (kind === "crew") {
        holdRuns();
        const calls = [fauxToolCall(reviewCartTool, { ...scout("Review the cart."), background: true }, { id: "" })];
        if (sibling !== "none") {
          calls.push(fauxToolCall("subagent", { ...scout("Review the totals."), background: true }, { id: "/1" }));
        }
        if (sibling === "invalid duplicate") calls.push(fauxToolCall("subagent", { tasks: 3 }, { id: "/1" }));
        await trackWithin(track, pi.prompt(...calls), "the nested crew acknowledgement turn", pi.close);
        if (sibling === "invalid duplicate") {
          const direct = pi.results.filter(
            ({ toolCallId, parentToolCallId }) => toolCallId === "/1" && parentToolCallId === undefined,
          );
          expect(direct.map(({ isError }) => isError)).toEqual([true, false]);
        }
      } else {
        const { command, release } = heldCommand(home.cwd, "nested-empty-id", "");
        const turn = pi.startCommand(track, "nested_command", { command, background: true }, "", release);
        await within(turn, "the nested command acknowledgement turn");
      }
      const task = expectReceipt(await pi.result(""));
      expect(pi.lifecycle.inspect(task)?.status).toBe("running");
      expect(pi.lifecycle.cancelOwned(task, pi.session.sessionManager)).toBeUndefined();
    });
  },
);
