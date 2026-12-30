import { copyFile } from "node:fs/promises";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { createInspector } from "../src/inspector.js";
import { renderLive } from "../src/renderer.js";
import { SUBAGENT_TOOL } from "../src/tool.js";
import { inspectFirstTask, TO_FIRST_TASK } from "./support/activity.js";
import { callTool, completed, failed, holdRuns, sessionTool, startedTasks, toolContext } from "./support/delegation.js";
import { onlyGroup, openPi, openPiRunning, openSavedPi, scout, sequence, tasks } from "./support/display.js";
import { KEYS, NOW, plain, scoutHome, taskView } from "./support/inspection.js";
import { liveAndResumed } from "./support/outcomes.js";
import { patient } from "./support/readiness.js";
import { withPendingWork } from "./support/temp-dir.js";

vi.mock("../src/runner.js");

const auth = { agent: "scout", title: "Token expiry", task: "Go through each login route.\nList endless tokens." };
const billing = { agent: "scout", title: "Invoice rounding", task: "Compare all totals.\nExplain each difference." };
const cache = { agent: "scout", title: "Stale entries", task: "Trace the eviction path.\nName the missed keys." };
const titled = [auth, billing, cache];
const titles = titled.map(({ title }) => title);
const instructionLines = titled.flatMap(({ task }) => task.split("\n"));
const titlesAndInstructions = [...titles, ...instructionLines];
const singleAndBatch = [auth, { tasks: [billing, cache] }];

describe("the title of a task", { timeout: 20_000 }, () => {
  it("is an optional text for a single task and for each task of a batch", () => {
    expect(SUBAGENT_TOOL.parameters).toMatchObject({
      properties: {
        title: { type: "string" },
        tasks: { items: { properties: { title: { type: "string" } }, required: ["agent", "task"] } },
      },
    });
    expect(SUBAGENT_TOOL.parameters).not.toHaveProperty("required");
  });

  it.each([
    ["a single task", auth, [auth]],
    ["a batch in which one task has none", { tasks: [auth, scout(billing.task), cache] }, titled],
  ])("is not passed to the child of %s", async (_name, params, expected) => {
    const home = await scoutHome();
    const runs = holdRuns();
    const cancel = new AbortController();
    await withPendingWork(async (track) => {
      let settled = false;
      const call = track(
        callTool(sessionTool(home), params, toolContext(home.cwd), cancel.signal).finally(() => {
          settled = true;
        }),
        () => cancel.abort(),
      );
      await vi.waitFor(() => {
        if (!settled) expect(runs).toHaveLength(expected.length);
      }, patient);
      if (settled) await call;

      expect(startedTasks(runs)).toEqual(expected.map(({ task }) => task));
      expect(sequence(JSON.stringify(runs.map(({ options }) => options)), titles)).toEqual([]);
    });
  });

  it("replaces the instructions in the calls, on the board and in the inspector", async () => {
    const pi = await openPiRunning(singleAndBatch, { started: 3 });

    const { conversation, live } = await pi.panes();
    expect(sequence(conversation, titlesAndInstructions)).toEqual(titles);
    expect(sequence(live, titlesAndInstructions)).toEqual(titles.toReversed());
    await inspectFirstTask(pi);
    for (const title of titles) {
      expect(new Set(sequence(pi.screen(), titlesAndInstructions))).toEqual(new Set([title]));
      pi.press(KEYS.left);
      await pi.settle();
    }
  });

  it("replaces the instructions in the calls and their results, live and resumed", async () => {
    const session = await openSavedPi();
    const { pi } = session;
    await pi.delegate(singleAndBatch, 3);
    await pi.finish(auth.task, completed("Two tokens never expire"));
    await pi.finish(billing.task, failed("Model overloaded"));
    await pi.finish(cache.task, completed("No key is missed"));
    await pi.parentReplied();

    await liveAndResumed(session, async (shown) => {
      const { conversation } = await shown.panes();
      expect(sequence(conversation, titlesAndInstructions)).toEqual([...titles, ...titles]);
      const labeled = [auth.title, "never expire", billing.title, "overloaded", cache.title, "No key"];
      expect(sequence(await onlyGroup(shown), labeled)).toEqual(labeled);
    });
  });

  it("is followed by the original instructions once Ctrl+O expands the calls", async () => {
    const pi = await openPiRunning(singleAndBatch, { started: 3 });

    await pi.toggleExpansion();

    const { conversation } = await pi.panes();
    const expected = titled.flatMap(({ title, task }) => [title, ...task.split("\n")]);
    expect(sequence(conversation, expected)).toEqual(expected);
  });

  it("stays in the inspector while P shows and hides the original instructions of the selected task", async () => {
    const pi = await openPiRunning(singleAndBatch, { started: 3 });
    await inspectFirstTask(pi);

    for (const expected of [auth.task.split("\n"), []]) {
      pi.press("p");
      await pi.settle();
      expect(pi.screen()).toContain(auth.title);
      expect(sequence(pi.screen(), instructionLines)).toEqual(expected);
    }
  });

  it("comes with the task number on the board if another task has the same one", async () => {
    const pi = await openPiRunning([{ tasks: [auth, { ...billing, title: auth.title }] }], { started: 2 });

    const { live } = await pi.panes();

    expect(sequence(live, [auth.title])).toHaveLength(2);
    expect(sequence(live, ["#\\d+"])).toEqual(["#2", "#1"]);
  });
});

describe("tasks without a title", { timeout: 20_000 }, () => {
  const labels = (...numbers: number[]) => numbers.flatMap((number) => ["scout", `#${number}`]);
  const numberedRows = (...numbers: number[]) => numbers.flatMap((number) => [`#${number}`, "scout"]);
  const labelsIn = (text: string) => sequence(text, ["scout", "#\\d+", ...tasks]);
  /** The inspector can repeat the agent and the number, as the title and next to the model. */
  const inspectedIn = (screen: string) => [...new Set(labelsIn(screen))];

  it.each([40, 100])("are listed on the board by agent and number in %i columns", (width) => {
    const views = tasks.map((task, index) => taskView({ id: String(index + 1), task }));
    const rows = renderLive(views, { now: NOW, rows: 10, width }).map((row) => row.slice(0, width));

    expect(labelsIn(plain(rows))).toEqual(numberedRows(4, 3, 2, 1));
  });

  it("keep their agent and number everywhere, through single calls, a later batch and a resumed session", async () => {
    const { pi, resume } = await openSavedPi();
    const [first, second, third, fourth] = tasks.map(scout);
    const turns = [
      { calls: [first!, second!], numbers: [1, 2] },
      { calls: [{ tasks: [third!, fourth!] }], numbers: [3, 4] },
    ];
    const shown: string[] = [];
    for (const { calls, numbers } of turns) {
      await pi.delegate(calls, pi.runs.length + 2);
      const { conversation, live } = await pi.panes();
      expect(labelsIn(live)).toEqual(numberedRows(...numbers.toReversed()));
      expect(labelsIn(conversation)).toEqual([...shown, ...labels(...numbers)]);
      for (const run of pi.runs.slice(-2)) run.finish(completed("Done"));
      await pi.parentReplied();
      shown.push(...labels(...numbers), ...numberedRows(...numbers));
    }

    pi.command("/taskcrew");
    await pi.settle();
    // The list starts with either the current run or the session.
    if (!labelsIn(pi.screen()).includes("#1")) pi.press("\t");
    for (const key of TO_FIRST_TASK) pi.press(key);
    await pi.settle();
    for (const number of [1, 2, 3, 4]) {
      expect(inspectedIn(pi.screen())).toEqual(labels(number));
      pi.press(KEYS.left);
      await pi.settle();
    }
    for (const key of [KEYS.escape, KEYS.escape]) pi.press(key);
    await pi.settle();

    const resumed = await resume();
    expect(labelsIn((await resumed.panes()).conversation)).toEqual(shown);
    await resumed.delegate([first!]);
    expect(labelsIn((await resumed.panes()).live)).toEqual(numberedRows(5));
    resumed.command("/taskcrew");
    await resumed.settle();
    expect(inspectedIn(resumed.screen())).toEqual(labels(5));
    resumed.press(KEYS.escape);
    resumed.runs[0]!.finish(completed("Done"));
    await resumed.parentReplied();
    expect(labelsIn((await resumed.panes()).conversation)).toEqual([...shown, ...labels(5), ...numberedRows(5)]);
  });

  it("show their instructions in the inspector only after P, at once and to the end, however long the output", () => {
    const lines = Array.from({ length: 30 }, (_, index) => `Check rule ${index + 1}.`);
    const inspector = createInspector({ now: () => NOW, height: 12, onClose: vi.fn() });
    inspector.update(taskView({ id: "1", task: lines.join("\n"), output: "Notes\n".repeat(50) }));
    const screen = () => plain(inspector.render(100));

    expect(inspectedIn(screen())).toEqual(labels(1));
    expect(screen()).not.toContain("Check rule");

    inspector.handleInput("p");
    expect(screen()).toContain("Check rule");
    const press = (key: string) => {
      inspector.handleInput(key);
      return screen();
    };
    for (let page = 0; page < 40; page++) press(KEYS.pageUp);
    const pages = [screen(), ...lines.map(() => press(KEYS.pageDown))].join("\n");
    expect(lines.filter((line) => !pages.includes(line))).toEqual([]);
  });
});

it("a session saved before tasks had titles shows its results and, once expanded, its instructions", async () => {
  const home = await scoutHome();
  const file = join(home.agentDir, "saved.jsonl");
  await copyFile(join(import.meta.dirname, "fixtures", "session-without-titles.jsonl"), file);
  const pi = await openPi(home, { sessionManager: SessionManager.open(file, home.agentDir, home.cwd) });

  const group = await onlyGroup(pi);
  expect(group).toMatch(/2 completed.*1 failed/);
  const results = ["Answer to Review auth", "Answer to Review billing", "Model overloaded"];
  expect(sequence(group, results)).toEqual(results);
  // The only task whose reply does not repeat its instructions.
  expect((await pi.panes()).conversation).not.toContain("Review cache");

  await pi.toggleExpansion();
  expect((await pi.panes()).conversation).toContain("Review cache");
}, 20_000);
