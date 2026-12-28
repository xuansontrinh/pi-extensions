import { readFileSync } from "node:fs";
import { chmod, writeFile } from "node:fs/promises";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { ENTER } from "./support/activity.js";
import { openSavedPi, scout } from "./support/display.js";
import { press } from "./support/history-view.js";
import {
  closeSettings,
  DAY_MS,
  historyHome,
  JSON_AGENT,
  ownDirOf,
  recordOf,
  replyTo,
  writtenSession,
} from "./support/history.js";
import { KEYS, patient } from "./support/inspection.js";
import { jsonl } from "./support/pi-events.js";
import { canDenyAccess, denyAccess } from "./support/settings.js";
import { writeFileIn } from "./support/temp-dir.js";

vi.mock("../src/runner.js");

const slow = { timeout: 60_000 };

it("says that a change was not saved if the user has left the settings by then", { timeout: 40_000 }, async () => {
  const { pi } = await openSavedPi();
  pi.command("/taskcrew settings");
  await vi.waitFor(() => expect(pi.screen()).toContain("❯"), patient);
  const file = await writeFileIn(getAgentDir(), "taskcrew/settings.json", "{");

  await press(pi, ENTER, KEYS.escape);

  const shown = () => pi.screen().replace(/\s+/g, " ");
  await vi.waitFor(() => expect(shown()).toContain("TaskCrew: a settings change was not saved: "), patient);
  expect(shown()).toContain("is not valid JSON");
  expect(readFileSync(file, "utf8")).toBe("{");
});

it("runs tasks without saving them, with a warning, if a file takes the place of the directory", slow, async () => {
  const home = await historyHome();
  const obstacle = await writeFileIn(home.agentDir, "taskcrew", "Not a directory");

  const { text, isError, notices } = await home.delegateOnce({ agent: JSON_AGENT, task: "Review auth" });

  expect({ text, isError }).toEqual({ text: replyTo("Review auth"), isError: false });
  expect(home.childSessions()).toEqual([]);
  expect(notices.at(-1)!.message).toMatch(/without saving their history: .*taskcrew is not a directory/);
  expect(readFileSync(obstacle, "utf8")).toBe("Not a directory");
});

it.runIf(canDenyAccess)(
  "runs tasks without saving or removing history, with a warning, if the directory cannot be opened",
  slow,
  async () => {
    const home = await historyHome({ history: { enabled: true, retentionDays: 1 } });
    const { file: expired } = await writtenSession(home.agentDir);
    await writeFile(recordOf(expired), jsonl({ pid: 1 }, { completedAt: Date.now() - 4 * DAY_MS }));
    await denyAccess(ownDirOf(home.agentDir));

    const { text, isError, notices } = await home.delegateOnce({ agent: JSON_AGENT, task: "Review auth" });

    expect({ text, isError }).toEqual({ text: replyTo("Review auth"), isError: false });
    expect(notices.at(-1)).toMatchObject({
      notifyType: "warning",
      message: expect.stringMatching(/^TaskCrew: .* without saving their history: .*taskcrew/),
    });
    await chmod(ownDirOf(home.agentDir), 0o700);
    expect(home.childSessions().map(({ file }) => file)).toEqual([expired]);
  },
);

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
