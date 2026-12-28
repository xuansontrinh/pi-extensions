import { readFileSync } from "node:fs";
import { chmod } from "node:fs/promises";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { ENTER } from "./support/activity.js";
import { openSavedPi, scout } from "./support/display.js";
import { press } from "./support/history-view.js";
import { closeSettings } from "./support/history.js";
import { KEYS, patient } from "./support/inspection.js";
import { writeFileIn } from "./support/temp-dir.js";

vi.mock("../src/runner.js");

// The other suites cover how Windows decides which settings to trust.
it.skipIf(process.platform === "win32")(
  "does not make a session trust the history settings that it had refused",
  { timeout: 40_000 },
  async () => {
    const { pi } = await openSavedPi();
    const agentDir = getAgentDir();
    const file = await writeFileIn(agentDir, "taskcrew/settings.json", '{"history":{"enabled":true}}');
    await chmod(file, 0o666);
    await pi.delegate([scout("Review auth")]);
    await pi.finish("Review auth");
    await pi.parentReplied();

    await closeSettings(agentDir);
    pi.command("/taskcrew settings");
    await vi.waitFor(() => expect(pi.screen()).toContain("❯"), patient);
    await press(pi, ENTER);
    const full = { board: { mode: "full" } };
    await vi.waitFor(() => expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject(full), patient);
    await press(pi, KEYS.escape);
    await pi.delegate([scout("Review billing")], 2);

    const sessions = pi.runs.map(({ options }) => options.history!.startSession());
    expect(await Promise.all(sessions)).toEqual([undefined, undefined]);
  },
);
