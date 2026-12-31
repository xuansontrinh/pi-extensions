import { readFileSync } from "node:fs";
import { chmod, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getAgentDir, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import * as config from "../src/config.js";
import { ENTER } from "./support/activity.js";
import { observeConversation } from "./support/background-conversation.js";
import { answerRuns, completed } from "./support/delegation.js";
import { openSavedPi, scout } from "./support/display.js";
import { press } from "./support/history-view.js";
import {
  becomeOtherUser,
  closeSettings,
  DAY_MS,
  historyHome,
  JSON_AGENT,
  ownDirOf,
  recordOf,
  replyTo,
  settingsOf,
  writtenSession,
} from "./support/history.js";
import { KEYS, patient, scoutHome } from "./support/inspection.js";
import { jsonl } from "./support/pi-events.js";
import { canDenyAccess, denyAccess, waitForSettingsSelection, writeSettings } from "./support/settings.js";
import {
  expectManagedHidden,
  expectManagedRefusals,
  managedCommands,
  managedTools,
  modelRequest,
  nestedCalls,
  selectSetting,
  shellHome,
  shellSession,
} from "./support/shell-session.js";
import { within } from "./support/task-lifecycle.js";
import { withPendingWork, writeFileIn } from "./support/temp-dir.js";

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

  const { text, isError, notices, completion } = await home.delegateOnce({ agent: JSON_AGENT, task: "Review auth" });

  expect({ receipt: JSON.parse(text), isError }).toMatchObject({ receipt: { background: true }, isError: false });
  expect(completion).toContain(replyTo("Review auth"));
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

    const { text, isError, notices, completion } = await home.delegateOnce({ agent: JSON_AGENT, task: "Review auth" });

    expect({ receipt: JSON.parse(text), isError }).toMatchObject({ receipt: { background: true }, isError: false });
    expect(completion).toContain(replyTo("Review auth"));
    expect(notices.at(-1)).toMatchObject({
      notifyType: "warning",
      message: expect.stringMatching(/^TaskCrew: .* without saving their history: .*taskcrew/),
    });
    await chmod(ownDirOf(home.agentDir), 0o700);
    expect(home.childSessions().map(({ file }) => file)).toEqual([expired]);
  },
);

type ShellPi = Awaited<ReturnType<typeof shellSession>>;
const retained = "private-before-refusal";
const forbidden = { command: "printf unsafe > forbidden" };

async function saveFullBoard(pi: ShellPi, file: string, preserved: object) {
  pi.press(ENTER);
  await vi.waitFor(() => expect(pi.screen()).toContain("Saved"), patient);
  expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject({ ...preserved, board: { mode: "full" } });
}

function expectRecovery(warnings: string[], file: string) {
  const general = warnings.filter((message) => /managed commands|taskcrew_command/i.test(message));
  expect(general, warnings.join("\n")).toHaveLength(1);
  const message = general[0]!;
  expect(message).toContain(file);
  expect(message).toMatch(/session/i);
  expect(message).toMatch(/unavailable|disabled|refus|won.t run|cannot run|blocked/i);
  expect(message).toMatch(/review|inspect|check (?:the )?contents/i);
  expect(message).toMatch(/\/reload|restart Pi/i);
  return message;
}

describe.skipIf(process.platform === "win32")("settings trust in a Pi session", slow, () => {
  it.each(["startup", "first crew use", "history cleanup", "opening settings", "saving settings"])(
    "refuses commands after repairing an unsafe opt-in detected on %s and saving an unrelated change",
    async (when) => {
      const home = await scoutHome();
      const file = await writeSettings(home.agentDir, managedCommands);
      const expose = () => chmod(file, 0o666);
      const { notify, extension } = observeConversation();
      const warnings = () => notify.mock.calls.filter(([, type]) => type === "warning").map(([message]) => message);
      if (when === "startup") await expose();
      if (when === "history cleanup") {
        await writtenSession(home.agentDir);
        const read = config.readConfig;
        const first = vi.spyOn(config, "readConfig").mockImplementationOnce(async (options) => {
          const trusted = await read(options);
          await expose();
          return trusted;
        });
        onTestFinished(() => void first.mockRestore());
      }
      const exposeOnCrewCall: ExtensionFactory = (api) => {
        api.on("tool_call", async ({ toolName }) => {
          if (toolName === "subagent") await expose();
        });
      };
      const pi = await shellSession(home, { before: [extension, exposeOnCrewCall], after: [nestedCalls] });
      if (when === "history cleanup") {
        await vi.waitFor(() => expect(warnings()).toContainEqual(expect.stringMatching(/expired history/)), patient);
      } else if (when !== "startup") {
        expect(pi.session.getActiveToolNames()).toEqual(expect.arrayContaining(managedTools));
        const authorized = await pi.command("taskcrew_command", { command: `printf ${retained}` }, "authorized");
        expect(authorized).toMatchObject({ isError: false, text: expect.stringContaining(retained) });
        if (when === "opening settings") await expose();
      }
      if (when === "first crew use") {
        answerRuns(() => completed("Review complete."));
        expect(await pi.command("subagent", scout("Review auth"), "review")).toMatchObject({ isError: false });
      }
      const repair = async () => {
        const firstWarnings = warnings();
        expect((await stat(file)).mode & 0o777).toBe(0o666);
        await closeSettings(home.agentDir);
        return firstWarnings;
      };
      let firstWarnings: string[] | undefined;
      if (when !== "opening settings" && when !== "saving settings") {
        expectManagedHidden(await modelRequest(pi));
        firstWarnings = await repair();
        expectManagedHidden(await modelRequest(pi));
        const result = await pi.command("taskcrew_command", forbidden, "repaired");
        expect.soft(result.isError, result.text).toBe(true);
      }
      await withPendingWork(async (track) => {
        const settings = track(pi.session.prompt("/taskcrew settings"), pi.close);
        await waitForSettingsSelection(pi);
        if (when === "saving settings") {
          await expose();
          pi.press(ENTER);
          await vi.waitFor(() => expect(pi.screen()).toMatch(/✗ other users can change/), patient);
          expect(pi.screen()).toMatch(/Board mode +Compact/);
        }
        firstWarnings ??= await repair();
        await saveFullBoard(pi, file, managedCommands);
        await selectSetting(pi, "Managed commands");
        const shown = pi.screen().replace(/\s+/g, " ");
        expect.soft(shown).toContain("cannot trust TaskCrew settings");
        expect.soft(shown).toMatch(/other users can change/i);
        pi.press(KEYS.escape);
        await within(settings, "closing TaskCrew settings");
        pi.session.setActiveToolsByName([...new Set([...pi.session.getActiveToolNames(), ...managedTools])]);
        expectManagedHidden(await modelRequest(pi));
        expect(pi.session.getCallableToolNames()).toEqual(expect.arrayContaining(managedTools));
        await expectManagedRefusals(pi, home.cwd, 1, retained);
        expect.soft(pi.selectionWrites).toEqual([]);
        const message = expectRecovery(firstWarnings, file);
        expect(message).toMatch(/other users can change|writable by others/i);
        expect(message).toMatch(/(?:remove|revoke|restrict|deny|disable|prevent)[^.]*writ|chmod\s+(?:go-w|600)/i);
        expect(expectRecovery(warnings(), file)).toBe(message);
      });
    },
  );

  it("keeps trusted edits on save without lifting Pi's independent tool restrictions", async () => {
    const home = await shellHome();
    const pi = await shellSession(home);
    const restricted = pi.session.getActiveToolNames().filter((name) => name !== "edit" && name !== "taskcrew_output");
    pi.session.setActiveToolsByName(restricted);
    await withPendingWork(async (track) => {
      const panel = track(pi.session.prompt("/taskcrew settings"), pi.close);
      await waitForSettingsSelection(pi);
      const edited = { ...managedCommands, maxConcurrency: 7 };
      const file = await writeSettings(home.agentDir, edited);
      await saveFullBoard(pi, file, edited);
      pi.press(KEYS.escape);
      await within(panel, "closing TaskCrew settings");
      expect(pi.session.getActiveToolNames().sort()).toEqual(restricted.sort());
      expect((await modelRequest(pi)).tools).toEqual(restricted);
      expect(pi.selectionWrites).toEqual([]);
      expect(await pi.command("taskcrew_command", { command: "printf trusted" }, "trusted")).toMatchObject({
        isError: false,
        text: expect.stringContaining("trusted"),
      });
    });
  });

  it("reports an ownership refusal and manual recovery once on stderr without a UI or history", async () => {
    const home = await shellHome();
    const other = becomeOtherUser();
    onTestFinished(() => void other.mockRestore());
    expect((await config.loadConfig(home)).history.problem).toMatch(/another user owns/);
    const messages: string[] = [];
    const capture = (text: unknown) => {
      messages.push(String(text));
      return true;
    };
    const spies = [
      vi.spyOn(process.stderr, "write").mockImplementation(capture),
      vi.spyOn(console, "error").mockImplementation(capture),
      vi.spyOn(console, "warn").mockImplementation(capture),
    ];
    onTestFinished(() => spies.forEach((spy) => spy.mockRestore()));
    const pi = await shellSession(home, { mode: "print" });
    const message = expectRecovery(messages, settingsOf(home.agentDir));
    expect(message).toMatch(/another user owns|not owned by|wrong owner/i);
    expect(message).toMatch(/(?:verify|check|fix|correct|restore)[^.]*owner|chown/i);
    await pi.prompt();
    expect(expectRecovery(messages, settingsOf(home.agentDir))).toBe(message);
  });
});

// The other suites cover how Windows decides which settings to trust.
it.skipIf(process.platform === "win32")(
  "does not make a session trust the history settings that it had refused",
  { timeout: 40_000 },
  async () => {
    const { pi } = await openSavedPi();
    const agentDir = getAgentDir();
    const file = await writeSettings(agentDir, { history: { enabled: true }, subagentExecution: "foreground" });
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
