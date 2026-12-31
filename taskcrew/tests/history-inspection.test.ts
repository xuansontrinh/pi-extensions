import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { copyFile, mkdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { fauxAssistantMessage, fauxText, fauxThinking, fauxToolCall } from "@earendil-works/pi-ai";
import { getAgentDir, SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readChildHistory } from "../src/history-reader.js";
import { ENTER, reportedProgress, toolEnd, toolStart } from "./support/activity.js";
import { completed, failed, type HeldRun } from "./support/delegation.js";
import { answerTo, openSavedPi, scout, sharingId, type Pi } from "./support/display.js";
import { closeView, numbersIn, openList, openTask, press } from "./support/history-view.js";
import { DAY_MS, historyDirOf, ownDirOf, recordOf } from "./support/history.js";
import { KEYS, patient, SECRET_THOUGHT } from "./support/inspection.js";
import { writeFileIn } from "./support/temp-dir.js";

vi.mock("../src/runner.js");

const slow = { timeout: 40_000 };
const SYSTEM_RULES = "SYSTEM-RULES";
const PRIVATE = new RegExp(`${SECRET_THOUGHT}|${SYSTEM_RULES}`);
const NOTE = "I will look at the callers next.";
const CONTENT = new RegExp(`${NOTE}|step-\\d|Answer to`);
const NOTICE = /\bHistory (?:missing|incomplete|expired)\b/g;

const steps = (count: number) => Array.from({ length: count }, (_, index) => `step-${index + 1}`);
const callsIn = (screen: string) => screen.match(/\bstep-\w+(?=\.ts)/g) ?? [];
const argumentsOf = (step: string) => ({ path: `/work/${step}.ts` });
const resultOf = (step: string) => `Result of ${step}`;

afterEach(() => {
  vi.useRealTimers();
});

const saveHistory = (enabled: boolean) =>
  writeFileIn(
    getAgentDir(),
    "taskcrew/settings.json",
    JSON.stringify({ history: { enabled }, subagentExecution: "foreground" }),
  );

/** The screen has room for a long activity log. */
async function openWithHistory() {
  const session = await openSavedPi({ size: { columns: 100, rows: 120 } });
  await saveHistory(true);
  return { ...session, historyDir: historyDirOf(getAgentDir()) };
}

/** Saves what a child Pi saves of its calls until `end`. It says something visible before the second one. */
async function startChild({ options }: HeldRun, calls: string[]) {
  const { file, complete } = (await options.history!.startSession())!;
  const child = SessionManager.open(file);
  child.appendMessage({ role: "system", content: SYSTEM_RULES, timestamp: Date.now() });
  child.appendMessage({ role: "user", content: `Task: ${options.task}`, timestamp: Date.now() });
  for (const [index, step] of calls.entries()) {
    const call = fauxToolCall("read", argumentsOf(step), { id: step });
    const content = [fauxThinking(SECRET_THOUGHT), ...(index === 1 ? [fauxText(NOTE)] : []), call];
    child.appendMessage(fauxAssistantMessage(content, { stopReason: "toolUse" }));
    child.appendMessage({
      role: "toolResult",
      toolCallId: step,
      toolName: "read",
      content: [{ type: "text", text: resultOf(step) }],
      isError: false,
      timestamp: Date.now(),
    });
  }
  return {
    file,
    async end() {
      child.appendMessage(fauxAssistantMessage(answerTo(options.task)));
      await complete();
    },
  };
}

/** Returns the file of its child's session. */
async function runTask(pi: Pi, task: string, calls: string[]): Promise<string> {
  await pi.delegate([scout(task)], pi.runs.length + 1);
  const { file, end } = await startChild(pi.runs.at(-1)!, calls);
  await end();
  await pi.finish(task);
  await pi.parentReplied();
  return file;
}

/** The tasks in either scope of the list. */
async function listedTasks(pi: Pi) {
  const scopes = [await openList(pi), await press(pi, "\t")];
  await closeView(pi);
  return [...new Set(scopes.flatMap(numbersIn))].toSorted();
}

/** What the inspector shows at first and in the full activity log, which has to include `awaited`. */
async function inspectedLog(pi: Pi, number: number, awaited: string) {
  const opened = await openTask(pi, number);
  const shown = async () => `${opened}\n${await press(pi)}`;
  pi.press("h");
  await vi.waitFor(async () => expect(await shown()).toContain(awaited), patient);
  const log = await shown();
  await closeView(pi);
  return log;
}

/** Expects no other notice, and the instructions and the result as ever. Returns the activity log. */
async function expectNotice(pi: Pi, notice: string) {
  const log = await inspectedLog(pi, 1, notice);
  expect(new Set(log.match(NOTICE))).toEqual(new Set([notice]));
  expect(log).toContain(answerTo("Review auth"));
  await openTask(pi, 1);
  expect((await press(pi, "p")).split("ORIGINAL INSTRUCTIONS")[1]).toContain("Review auth");
  await closeView(pi);
  return log;
}

/** What a caller of the reader learns, also from an error. */
async function readOrRefusal(file: string): Promise<string> {
  try {
    return `${JSON.stringify(await readChildHistory(file))}`;
  } catch (error) {
    return String(error);
  }
}

/** Cuts off the end of the line with the text. */
async function cutLine(file: string, text: string) {
  const lines = (await readFile(file, "utf8")).trimEnd().split("\n");
  await writeFile(file, lines.map((line) => (line.includes(text) ? line.slice(0, -20) : line)).join("\n"));
}

const savedFiles = (dir: string) =>
  readdirSync(dir)
    .toSorted()
    .map((name) => {
      const file = join(dir, name);
      return { name, content: readFileSync(file, "utf8"), mtimeMs: statSync(file).mtimeMs };
    });

describe("the saved history of a task", slow, () => {
  it("has every call and visible message, also once they have left the memory and after a resume", async () => {
    const { pi, resume, historyDir } = await openWithHistory();
    const all = steps(60);
    await pi.delegate([scout("Review auth")]);
    const [run] = pi.runs;
    const { end } = await startChild(run!, all);
    const events = all.flatMap((step) => [
      toolStart(step, "read", argumentsOf(step)),
      toolEnd(step, "read", resultOf(step)),
    ]);
    run!.options.onProgress!(await reportedProgress(...events));

    async function expectFullLog(shown: Pi) {
      await openTask(shown, 1);
      shown.press("h");
      await vi.waitFor(async () => expect(callsIn(await press(shown))).toEqual(all), patient);
      const log = await press(shown);
      expect(log).toContain(NOTE);
      expect(log).not.toMatch(/\bunavailable\b|Result of/);
      expect(log.match(NOTICE)).toBeNull();

      const toFirstCall = Array<string>(2 * all.length).fill(KEYS.up);
      const opened = await press(shown, ...toFirstCall, ENTER);
      expect(opened).toContain("/work/step-1.ts");
      expect(opened.match(/Result of step-\d+/g)).toEqual([resultOf("step-1")]);
      expect(await press(shown, ENTER)).not.toContain("Result of");
      await closeView(shown);
    }
    await expectFullLog(pi);
    await end();
    await pi.finish("Review auth");
    await pi.parentReplied();
    const saved = savedFiles(historyDir);
    await expectFullLog(pi);
    const resumed = await resume();
    await expectFullLog(resumed);

    expect(resumed.runs).toEqual([]);
    expect(savedFiles(historyDir)).toEqual(saved);
  });

  it("belongs to its own task although calls share an ID and their instructions", async () => {
    const { pi, resume } = await openWithHistory();
    const same = scout("Review auth");
    await pi.delegate([sharingId({ tasks: [same, same] }), sharingId(same)], 3);
    const names = ["step-a", "step-b", "step-c"];
    // The children start in another order than their tasks were submitted.
    for (const index of [2, 0, 1]) await (await startChild(pi.runs[index]!, [names[index]!])).end();
    for (const [index, run] of pi.runs.entries()) run.finish(completed(`Finding ${index + 1}`));
    await pi.parentReplied();

    const resumed = await resume();

    for (const [index, name] of names.entries()) {
      const log = await inspectedLog(resumed, index + 1, name);
      expect(new Set(callsIn(log))).toEqual(new Set([name]));
      expect(log).toContain(`Finding ${index + 1}`);
    }
  });
});

describe("the task list of a resumed session", slow, () => {
  it("leaves out a task that ran with history off, whose result stays in the conversation", async () => {
    const { pi, resume } = await openWithHistory();
    await saveHistory(false);
    await pi.delegate([scout("Review auth")]);
    await pi.finish("Review auth");
    await pi.parentReplied();
    expect(await listedTasks(pi)).toEqual(["#1"]);

    await saveHistory(true);
    const saving = await resume();
    await runTask(saving, "Review billing", ["step-billing"]);
    await saving.close();
    const resumed = await resume();

    expect(await listedTasks(resumed)).toEqual(["#2"]);
    expect(resumed.history()).toContain(answerTo("Review auth"));
  });

  it("has a task whose parent was killed after the child had started", async () => {
    const { pi, file } = await openWithHistory();
    await pi.delegate([scout("Review auth")]);
    const { end } = await startChild(pi.runs[0]!, ["step-auth"]);
    // A killed parent leaves behind what it has saved so far.
    const interrupted = join(dirname(file), "interrupted.jsonl");
    await copyFile(file, interrupted);
    await end();
    await pi.finish("Review auth");
    await pi.parentReplied();

    await pi.runtime.switchSession(interrupted);
    await pi.settle();

    expect(await listedTasks(pi)).toEqual(["#1"]);
    await inspectedLog(pi, 1, "step-auth.ts");
  });

  it("has the earlier tasks with their titles and outcomes, next to those of the current run", async () => {
    const { pi, resume } = await openWithHistory();
    await pi.delegate([{ ...scout("Review auth"), title: "Token expiry" }, scout("Review billing")]);
    for (const run of pi.runs) await (await startChild(run, ["step-1"])).end();
    await pi.finish("Review auth");
    await pi.finish("Review billing", failed("Model overloaded"));
    await pi.parentReplied();

    async function expectOutcomes(shown: Pi) {
      const rows = (await openList(shown)).split("\n");
      expect(rows.find((row) => row.includes("#1"))).toMatch(/✓ Completed +Crew scout — Token expiry\b/);
      expect(rows.find((row) => row.includes("#2"))).toMatch(/✗ Failed +Crew scout\b/);
      await closeView(shown);
    }
    await expectOutcomes(pi);
    const resumed = await resume();
    await expectOutcomes(resumed);

    await resumed.delegate([scout("Review cache")]);
    const run = await openList(resumed);
    expect(run).toMatch(/\bCurrent run · 1\b.*\bSession · 3\b/);
    expect(numbersIn(run)).toEqual(["#3"]);
    expect(numbersIn(await press(resumed, "\t"))).toEqual(["#3", "#2", "#1"]);
    expect(resumed.runs).toHaveLength(1);
  });
});

describe("the tasks of other branches", slow, () => {
  it("are left out after /tree, until their branch is selected again", async () => {
    const { pi, sessionManager, resume } = await openWithHistory();
    await runTask(pi, "Review auth", ["step-auth"]);
    const shared = sessionManager.getLeafId()!;
    await runTask(pi, "Review billing", ["step-billing"]);
    const abandoned = sessionManager.getLeafId()!;
    expect(await listedTasks(pi)).toEqual(["#1", "#2"]);

    await pi.runtime.session.navigateTree(shared);
    expect(await listedTasks(pi)).toEqual(["#1"]);
    await runTask(pi, "Review cache", ["step-cache"]);
    expect(await listedTasks(pi)).toEqual(["#1", "#3"]);

    const resumed = await resume();
    expect(await listedTasks(resumed)).toEqual(["#1", "#3"]);
    await resumed.runtime.session.navigateTree(abandoned);
    expect(await listedTasks(resumed)).toEqual(["#1", "#2"]);
    await inspectedLog(resumed, 2, "step-billing.ts");
  });

  it("are left out of a fork, which shows the inherited history from the same files", async () => {
    const { pi, file, sessionManager, historyDir } = await openWithHistory();
    await runTask(pi, "Review auth", ["step-auth"]);
    await runTask(pi, "Review billing", ["step-billing"]);
    const saved = savedFiles(historyDir);
    const prompts = sessionManager
      .getEntries()
      .filter((entry) => entry.type === "message" && entry.message.role === "user");

    await pi.runtime.fork(prompts[1]!.id);
    await pi.settle();

    expect(pi.runtime.session.sessionFile).not.toBe(file);
    expect(await listedTasks(pi)).toEqual(["#1"]);
    await inspectedLog(pi, 1, "step-auth.ts");
    await pi.runtime.switchSession(file);
    await pi.settle();
    expect(await listedTasks(pi)).toEqual(["#1", "#2"]);
    expect(savedFiles(historyDir)).toEqual(saved);
  });
});

describe("a saved session", slow, () => {
  it("is shown without its system instructions and private reasoning, whatever is expanded", async () => {
    const { pi, resume } = await openWithHistory();
    await runTask(pi, "Review auth", steps(3));
    const resumed = await resume();

    const screens = [await openTask(resumed, 1), await press(resumed, "h")];
    for (const _call of steps(5)) screens.push(await press(resumed, ENTER), await press(resumed, KEYS.up));
    screens.push(await press(resumed, "p"));

    const shown = screens.join("\n");
    for (const text of [NOTE, ...steps(3).map(resultOf)]) expect(shown).toContain(text);
    expect(shown).not.toMatch(PRIVATE);
  });

  it("is read without its system instructions and private reasoning, and without a change to its files", async () => {
    const { pi, historyDir } = await openWithHistory();
    const file = await runTask(pi, "Review auth", steps(3));
    const saved = savedFiles(historyDir);

    const history = JSON.stringify(await readChildHistory(file));

    for (const text of [NOTE, ...steps(3).map(resultOf)]) expect(history).toContain(text);
    expect(history).not.toMatch(PRIVATE);
    expect(savedFiles(historyDir)).toEqual(saved);
  });

  const outside: [place: string, dirOf: (historyDir: string) => string][] = [
    ["the parent's sessions", () => join(getAgentDir(), "sessions")],
    ["the directory above the history", () => ownDirOf(getAgentDir())],
    ["a directory whose path starts like that of the history", (historyDir) => `${historyDir}-old`],
    ["a path that leads out of the history", (historyDir) => `${historyDir}/../../sessions`],
  ];
  it.each(outside)("is not read from %s", async (_place, dirOf) => {
    const { pi, historyDir } = await openWithHistory();
    const file = await runTask(pi, "Review auth", steps(3));
    await mkdir(dirOf(historyDir), { recursive: true });
    // `join` would resolve the path.
    const copy = `${dirOf(historyDir)}/${basename(file)}`;
    await copyFile(file, copy);
    await copyFile(recordOf(file), recordOf(copy));

    expect(await readOrRefusal(file)).toMatch(CONTENT);
    expect(await readOrRefusal(copy)).not.toMatch(CONTENT);
  });

  // On Windows, a link to a file needs a privilege that most users do not have.
  it.skipIf(process.platform === "win32")("is not read through a link to a file outside the history", async () => {
    const { pi } = await openWithHistory();
    const file = await runTask(pi, "Review auth", steps(3));
    const target = join(getAgentDir(), "sessions", basename(file));
    await rename(file, target);
    await symlink(target, file);

    expect(await readOrRefusal(file)).not.toMatch(CONTENT);
  });

  async function removeWithRecord(file: string) {
    await rm(file);
    await rm(recordOf(file));
  }
  const damages: [state: string, notice: string, damage: (file: string) => Promise<void>, kept: string[]][] = [
    // Only a search of the directory could still find it.
    ["renamed", "History missing", (file) => rename(file, join(dirname(file), `${randomUUID()}.jsonl`)), []],
    ["removed before its time with its record", "History missing", removeWithRecord, []],
    ["empty", "History incomplete", (file) => writeFile(file, ""), []],
    ["not a session", "History incomplete", (file) => writeFile(file, "{ not a session"), []],
    ["cut off", "History incomplete", (file) => cutLine(file, answerTo("Review auth")), steps(3)],
    ["damaged in between", "History incomplete", (file) => cutLine(file, "/work/step-2.ts"), ["step-1", "step-3"]],
  ];
  it.each(damages)("that is %s is shown as '%s' with what is left", async (_state, notice, damage, kept) => {
    const { pi, resume, historyDir } = await openWithHistory();
    await damage(await runTask(pi, "Review auth", steps(3)));
    const left = savedFiles(historyDir);

    const log = await expectNotice(await resume(), notice);

    expect(new Set(callsIn(log))).toEqual(new Set(kept));
    expect(savedFiles(historyDir)).toEqual(left);
  });

  it("that has expired is said to be so in every fork, with the task and its result", async () => {
    const { pi, sessionManager, resume } = await openWithHistory();
    const saved = await runTask(pi, "Review auth", ["step-auth"]);
    await pi.runtime.fork(sessionManager.getLeafId()!, { position: "at" });
    const fork = pi.runtime.session.sessionFile!;

    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 15 * DAY_MS });
    const resumed = await resume();
    expect(existsSync(saved)).toBe(false);

    await expectNotice(resumed, "History expired");
    await resumed.runtime.switchSession(fork);
    await resumed.settle();
    await expectNotice(resumed, "History expired");
  });
});
