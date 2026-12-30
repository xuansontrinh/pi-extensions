import { Worker } from "node:worker_threads";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { expect, it, onTestFinished, vi } from "vitest";
import { ENTER } from "./support/activity.js";
import { delegationHome } from "./support/delegation.js";
import { memoryTerminal } from "./support/display.js";
import { KEYS } from "./support/inspection.js";
import { suiteTimeout } from "./support/ownership.js";

const TAB = "\t";
const suggestion = /settings\s+Configure TaskCrew/;
const settingsPanel = /TASKCREW +Settings\b/;
const emptyList = /No (?:crew |matching )?tasks (?:to (?:list|show)|yet)|No matching tasks\./i;

async function openEditor() {
  const worker = new Worker(new URL("./fixtures/taskcrew-editor.mjs", import.meta.url), {
    workerData: await delegationHome(),
    env: { ...process.env, PI_OFFLINE: "1" },
  });
  onTestFinished(async () => {
    await worker.terminate();
  });
  let error: unknown;
  let editorText: string | undefined;
  let written = "";
  let greeted = false;
  const terminal = memoryTerminal({ columns: 110, rows: 35 });
  worker.on("error", (failure) => {
    error = failure;
  });
  worker.on("message", (message: { text?: string; editor?: string; greeted?: boolean }) => {
    if (message.text) {
      terminal.terminal.write(message.text);
      written += stripTerminalSequences(message.text);
    }
    if (message.editor !== undefined) editorText = message.editor;
    if (message.greeted) greeted = true;
  });
  const waitFor = (check: () => void, timeout = 2000) =>
    vi.waitFor(
      () => {
        expect(error, "Pi's interactive loop").toBeUndefined();
        check();
      },
      { timeout },
    );
  await waitFor(() => expect(editorText).toBe(""), 5000);
  return {
    press: (...keys: string[]) => worker.postMessage(keys),
    editor: () => editorText,
    written: () => written,
    screen: terminal.screen,
    greeted: () => greeted,
    waitFor,
  };
}

it.each(["/taskcrew ", "/taskcrew s", "/taskcr"])(
  "completes settings from %j with native suggestions without submitting",
  suiteTimeout,
  async (prefix) => {
    const pi = await openEditor();
    pi.press(...prefix);
    if (prefix === "/taskcr") {
      await pi.waitFor(() => expect(pi.written()).toMatch(/\btaskcrew\s+\S/));
      pi.press(TAB);
      await pi.waitFor(() => expect(pi.editor()?.trimEnd()).toBe("/taskcrew"));
    } else {
      await pi.waitFor(() => expect(pi.written()).toMatch(suggestion));
    }
    pi.press(TAB);

    await pi.waitFor(() => expect(pi.editor()?.trimEnd()).toBe("/taskcrew settings"));
    expect(pi.written()).not.toMatch(settingsPanel);
    pi.press(ENTER);
    await pi.waitFor(() => expect(pi.written()).toMatch(settingsPanel));
  },
);

it(
  "dismisses suggestions with Escape, preserves bare /taskcrew, and leaves unrelated completions alone",
  suiteTimeout,
  async () => {
    const pi = await openEditor();
    pi.press(..."/demo-hel");
    await pi.waitFor(() => expect(pi.written()).toContain("Demo greeting"));
    pi.press(TAB);
    await pi.waitFor(() => expect(pi.editor()?.trimEnd()).toBe("/demo-hello"));
    expect(pi.greeted()).toBe(false);
    pi.press(ENTER);
    await pi.waitFor(() => expect(pi.greeted()).toBe(true));

    pi.press(..."/taskcrew", ENTER);
    await pi.waitFor(() => expect(pi.written()).toMatch(emptyList));
    expect(pi.written()).not.toMatch(settingsPanel);
    pi.press(KEYS.escape);

    const offset = pi.written().length;
    pi.press(..."/taskcrew ");
    await pi.waitFor(() => expect(pi.screen()).toMatch(suggestion));
    pi.press(KEYS.escape);
    await pi.waitFor(() => {
      expect(pi.screen()).not.toMatch(suggestion);
      expect(pi.editor()?.trimEnd()).toBe("/taskcrew");
    });
    pi.press(ENTER);
    await pi.waitFor(() => expect(pi.written().slice(offset)).toMatch(emptyList));
    expect(pi.written().slice(offset)).not.toMatch(settingsPanel);
  },
);
