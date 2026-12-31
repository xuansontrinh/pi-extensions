import { fauxToolCall } from "@earendil-works/pi-ai";
import { expect, it, onTestFinished, vi } from "vitest";
import * as config from "../src/config.js";
import { dispatchRuns } from "./support/activity.js";
import { completed, globalAgentsDir, holdRuns, waitForStartedTasks, writeAgent } from "./support/delegation.js";
import { gate, openPi, scout } from "./support/display.js";
import { KEYS, scoutHome } from "./support/inspection.js";
import { suiteTimeout } from "./support/ownership.js";
import { patient } from "./support/readiness.js";
import { writeSettings } from "./support/settings.js";
import { chooseSetting, shellHome, shellSession } from "./support/shell-session.js";
import { within } from "./support/task-lifecycle.js";
import { withPendingWork, writeFileIn } from "./support/temp-dir.js";

vi.mock("../src/runner.js");

it.each(["ctrl+alt+b", "off", "conflict"])(
  "advertises only usable shortcuts in chat: %s",
  suiteTimeout,
  async (choice) => {
    const home = await scoutHome();
    if (choice === "conflict") {
      await writeFileIn(
        home.agentDir,
        "keybindings.json",
        JSON.stringify({ "tui.editor.deleteCharBackward": "alt+down" }),
      );
    }
    await writeSettings(home.agentDir, {
      ...(choice !== "conflict" && { backgroundShortcut: choice }),
      subagentExecution: "foreground",
    });
    const pi = await shellSession(home);
    const runs = holdRuns();
    await withPendingWork(async (track) => {
      const turn = track(pi.prompt(fauxToolCall("subagent", scout("Review totals"))), () => pi.session.abort());
      await waitForStartedTasks(runs, 1);
      runs[0]!.options.onStart?.();
      pi.press("s");
      await vi.waitFor(() => {
        expect(pi.screen()).toMatch(/^s$/m);
        expect(pi.screen()).toContain("/taskcrew Tasks");
        expect(pi.screen()).not.toContain("S Settings");
        if (choice === "ctrl+alt+b") expect(pi.screen()).toContain("Ctrl+Alt+B Background all");
        else expect(pi.screen()).not.toContain("Background all");
      }, patient);
      runs[0]!.finish(completed("Review complete."));
      await within(turn, "finishing the foreground review");
    });
  },
);

it("does not repeat the background move when Kitty reports Alt+Down release", suiteTimeout, async () => {
  const pi = await shellSession(await scoutHome({ subagentExecution: "foreground" }));
  const runs = holdRuns();
  await withPendingWork(async (track) => {
    const turn = track(pi.prompt(fauxToolCall("subagent", scout("Review totals"))), pi.close);
    await waitForStartedTasks(runs, 1);
    runs[0]!.options.onStart?.();
    await vi.waitFor(() => expect(pi.screen()).toContain("Background all"), patient);
    pi.press(KEYS.altDown);
    pi.press("\x1b[1;3:3B");
    await within(turn, "moving the running review");
    await vi.waitFor(() => expect(pi.screen()).toContain("Moved to background · #1"), patient);
    expect(pi.screen()).toContain("Moved 1 task to the background without restarting.");
    expect(pi.screen()).not.toContain("No eligible foreground tasks.");
    runs[0]!.finish(completed("Review complete."));
  });
});

it.each(["regular", "fullscreen"] as const)(
  "shows settings alone from the task list and restores the board in %s chat",
  suiteTimeout,
  async (tuiMode) => {
    const pi = await openPi(await scoutHome({ subagentExecution: "foreground" }), { tuiMode });
    await withPendingWork(async (track) => {
      const started = track(pi.delegate([{ tasks: [scout("Review totals"), scout("Review cart")] }], 2), () => {});
      const turn = track(pi.parentReplied(), () => pi.runtime.session.abort());
      await started;
      dispatchRuns(pi);
      const footer = "Alt+↓ Background all  /taskcrew Tasks";
      await vi.waitFor(() => expect(pi.screen()).toContain(footer), patient);
      const panel = track(pi.runtime.session.prompt("/taskcrew"), pi.close);
      await vi.waitFor(() => expect(pi.screen()).toContain("Batch #1, #2"), patient);
      pi.press("s");
      await vi.waitFor(() => expect(pi.screen()).toMatch(/TASKCREW +Settings\b/), patient);
      expect(pi.screen()).not.toContain(footer);
      expect(pi.screen()).not.toContain("2 running");
      pi.press(KEYS.escape);
      await vi.waitFor(() => expect(pi.screen()).toContain("Batch #1, #2"), patient);
      pi.press(KEYS.escape);
      await within(panel, "closing the task list");
      await vi.waitFor(() => expect(pi.screen()).toContain(footer), patient);
      for (const run of pi.runs) run.finish(completed("Review complete."));
      await within(turn, "finishing both reviews");
    });
  },
);

it("opens usable settings after a slow read while background tasks continue", suiteTimeout, async () => {
  const home = await shellHome();
  await writeAgent(globalAgentsDir(home), "scout");
  const pi = await shellSession(home);
  const runs = holdRuns();
  await withPendingWork(async (track) => {
    const turn = track(
      pi.prompt(fauxToolCall("subagent", { tasks: [scout("Review totals"), scout("Review cart")], background: true })),
      () => pi.session.abort(),
    );
    await waitForStartedTasks(runs, 2);
    for (const run of runs) run.options.onStart?.();
    await within(turn, "returning to chat with background tasks");
    await vi.waitFor(() => expect(pi.screen()).toContain("/taskcrew Tasks"), patient);
    expect(pi.screen()).not.toContain("Background all");
    const reading = gate();
    const loaded = gate();
    const readConfig = config.readConfig;
    const read = vi.spyOn(config, "readConfig").mockImplementationOnce(async (options) => {
      reading.open();
      await loaded.opened;
      return readConfig(options);
    });
    onTestFinished(() => void read.mockRestore());
    const panel = track(pi.session.prompt("/taskcrew settings"), async () => {
      loaded.open();
      await pi.close();
    });
    await within(reading.opened, "reading TaskCrew settings");
    expect(pi.screen()).not.toMatch(/TASKCREW +Settings\b/);
    loaded.open();
    await vi.waitFor(() => expect(pi.screen()).toMatch(/TASKCREW +Settings\b/), patient);
    expect(pi.screen()).toMatch(/Managed commands +On\b/);
    expect(pi.screen()).not.toContain("/taskcrew Tasks");
    await chooseSetting(pi, "Managed commands", "Off");
    await vi.waitFor(() => expect(pi.screen()).toMatch(/Managed commands +Off\b/), patient);
    pi.press(KEYS.escape);
    await within(panel, "closing TaskCrew settings");
    await vi.waitFor(() => expect(pi.screen()).toContain("/taskcrew Tasks"), patient);
    for (const run of runs) run.finish(completed("Review complete."));
  });
});
