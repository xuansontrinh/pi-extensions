import { readFile, writeFile } from "node:fs/promises";
import {
  DEFAULT_MAX_BYTES,
  findCutPoint,
  SessionManager,
  type ExtensionAPI,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { createExecutionState } from "../src/execution-state.js";
import {
  describeCall,
  outcomesOf,
  renderCallResult,
  renderGroup,
  renderLive,
  renderProgress,
  unchangedDetails,
  type TaskStatus,
  type TaskView,
} from "../src/renderer.js";
import { createTaskBoard } from "../src/tool.js";
import {
  describeOutcomes,
  GROUP_ENTRY,
  latestResults,
  OUTCOMES_ENTRY,
  savedResults,
  shownTurns,
  ungroupedTurns,
  type CallOutcomes,
  type CallPlace,
} from "../src/transcript.js";
import type { ThinkingLevel } from "../src/types.js";
import { verifyCall } from "../src/verification.js";
import { completed, failed } from "./support/delegation.js";
import {
  answerTo,
  expectOneGroup,
  openPi,
  openPiRunning,
  openSavedPi,
  overlappingCalls,
  scout,
  sequence,
  shownGroups,
  shownIn,
  SMALL,
  type Pi,
} from "./support/display.js";
import { NOW, scoutHome, taskView } from "./support/inspection.js";
import { groupWithoutStatuses, interceptExit, unreadable, withUnreadable } from "./support/outcomes.js";

vi.mock("../src/runner.js");

const LIMIT = 100;

const view = (id: string, status: TaskStatus = "completed", output = "") => taskView({ id, status, output });

const fill = (board: ReturnType<typeof createTaskBoard>, count: number, status: TaskStatus = "completed") => {
  for (let index = 0; index < count; index++) board.set(view(`task-${index}`, status));
};

const ids = (board: ReturnType<typeof createTaskBoard>) => board.list().map(({ id }) => id);

const isReply = (entry: SessionEntry) => entry.type === "message" && entry.message.role === "toolResult";

type Session = Awaited<ReturnType<typeof openSavedPi>>;

async function resumeEdited({ pi, file, resume }: Session, edit: (entries: any[]) => unknown[]) {
  await pi.close();
  const entries = (await readFile(file, "utf8")).trimEnd().split("\n");
  const edited = edit(entries.map((line) => JSON.parse(line)));
  await writeFile(file, edited.map((entry) => `${JSON.stringify(entry)}\n`).join(""));
  return resume();
}

const reversed = (details: any) => ({ ...details, tasks: details.tasks.toReversed() });

describe("session task history", () => {
  it("keeps every task up to the retention limit", () => {
    const board = createTaskBoard();
    fill(board, LIMIT);

    expect(board.list()).toHaveLength(LIMIT);
    expect(ids(board)[0]).toBe("task-0");
  });

  it("removes the oldest finished tasks beyond the limit", () => {
    const board = createTaskBoard();
    fill(board, LIMIT + 3);

    expect(board.list()).toHaveLength(LIMIT);
    expect(ids(board)[0]).toBe("task-3");
    expect(ids(board).at(-1)).toBe(`task-${LIMIT + 2}`);
  });

  it.each(["failed", "cancelled"] as const)("treats a %s task as finished", (status) => {
    const board = createTaskBoard();
    board.set(view("old", status));
    fill(board, LIMIT);

    expect(ids(board)).not.toContain("old");
    expect(board.list()).toHaveLength(LIMIT);
  });

  it("preserves queued and running tasks however old they are", () => {
    const board = createTaskBoard();
    board.set(view("waiting", "queued"));
    board.set(view("working", "running"));
    fill(board, LIMIT + 5);

    expect(ids(board)).toContain("waiting");
    expect(ids(board)).toContain("working");
    expect(board.list()).toHaveLength(LIMIT);
    expect(ids(board)).not.toContain("task-0");
  });

  it("keeps unfinished tasks even when they exceed the limit", () => {
    const board = createTaskBoard();
    fill(board, LIMIT + 2, "running");

    expect(board.list()).toHaveLength(LIMIT + 2);
  });

  it("removes a task once it finishes and newer tasks push it out", () => {
    const board = createTaskBoard();
    board.set(view("first", "running"));
    fill(board, LIMIT - 1);
    expect(ids(board)).toContain("first");

    board.set(view("first", "completed"));
    board.set(view("newest"));

    expect(ids(board)).not.toContain("first");
    expect(board.list()).toHaveLength(LIMIT);
  });

  it("updates one of two runs of an agent in place, without duplicating, reordering or mixing them", () => {
    const board = createTaskBoard();
    board.set(view("run-1", "running", "auth notes"));
    board.set(view("run-2", "running", "billing notes"));
    board.set(view("run-1", "completed", "auth done"));

    expect(board.list().map(({ id, agent, status, output }) => [id, agent, status, output])).toEqual([
      ["run-1", "scout", "completed", "auth done"],
      ["run-2", "scout", "running", "billing notes"],
    ]);
  });

  it("tells subscribers which tasks an update removed, even the updated one", () => {
    const board = createTaskBoard();
    const seen: string[][] = [];
    fill(board, LIMIT, "running");
    board.subscribe(({ id }, removed) => seen.push([id, ...removed]));

    board.set(view("task-0", "completed"));
    board.set(view("late", "running"));
    board.set(view("extra", "completed"));

    expect(seen).toEqual([["task-0"], ["late", "task-0"], ["extra", "extra"]]);
  });

  it("notifies subscribers of each update until they unsubscribe", () => {
    const board = createTaskBoard();
    const seen: string[] = [];
    const unsubscribe = board.subscribe(({ id, output }) => seen.push(`${id}:${output}`));

    board.set(view("a", "running", "one"));
    board.set(view("b", "running", "two"));
    unsubscribe();
    board.set(view("a", "completed", "three"));

    expect(seen).toEqual(["a:one", "b:two"]);
  });
});

describe("the live area", { timeout: 20_000 }, () => {
  const views = [
    view("done", "completed"),
    view("waiting", "queued"),
    view("working", "running"),
    view("busy", "running"),
  ].map((task) => ({ ...task, task: task.id }));
  const live = (rows: number) =>
    renderLive(views, { now: NOW, rows }).map((row) => row.match(/— (\w+)|\+\d more/)?.[0]);

  it("lists every task in submission order while there is room", () => {
    expect(live(10).slice(0, 4)).toEqual(["— done", "— waiting", "— working", "— busy"]);
    expect(live(4)).toHaveLength(4);
  });

  it("prefers running to queued to finished tasks when there is less room, and counts the rest", () => {
    expect(live(3)).toEqual(["— working", "— busy", "+2 more"]);
    expect(live(1)).toEqual(["+4 more"]);
    expect(live(0)).toEqual([]);
  });

  it("keeps the status, a tool and the start of the task in 40 columns when all of them are long", () => {
    const tools = ["read_file", "search_everything", "bash"].map((name) => ({ name, state: "running" as const }));
    const long = taskView({ agent: "authorization-reviewer", task: "Review billing and every invoice", tools });

    const [row = ""] = renderLive([long], { now: NOW, rows: 2, width: 40 });

    expect(row.slice(0, 40)).toMatch(/^▶ aut… running \(read_file…\) — Review/);
  });

  const similarTasks = ["auth", "billing", "cache", "docs"].map((part) => `Review changes in ${part}`);
  const tasksOf = (tasks: string[], agent = "scout") =>
    tasks.map((task, index) => taskView({ id: `${index + 1}`, agent, task }));
  const similar = tasksOf(similarTasks);
  const numbers = (tasks: TaskView[], width: number, rows = 10) =>
    renderLive(tasks, { now: NOW, rows, width }).flatMap((row) => row.slice(0, width).match(/ #\d+/) ?? []);

  const takingTurns = (tasks: TaskView[], tool: string) => {
    const tools = [{ name: tool, state: "running" as const }];
    return tasks.map((_task, turn) =>
      renderLive(
        tasks.map((task, index) => (index < turn ? { ...task, status: "completed" } : { ...task, tools })),
        { now: NOW, rows: 2, width: 40 },
      ).map((row) => row.slice(0, 40)),
    );
  };

  it("tells similar tasks of one agent apart as they take turns on the only row next to the count", () => {
    expect(takingTurns(similar, "grep")).toEqual(
      similar.map(({ id }) => [
        expect.stringMatching(`^▶ sco… running #${id} \\(grep\\) — Review`),
        expect.stringMatching(/^\+3 more/),
      ]),
    );
  });

  it.each([
    ["one that just fits and one that is cut to the same text", "Review API"],
    ["those whose rows differ only in how much of the agent's name fits", "Review UI"],
  ])("tells tasks of one agent apart, such as %s", (_which, task) => {
    const tasks = tasksOf([task, `${task} docs`, "Check auth", "Check tests"]);

    expect(takingTurns(tasks, "powershell").map(([row]) => row)).toEqual([
      expect.stringMatching(/^▶ sco… running #1 \(powershell\) — Review/),
      expect.stringMatching(/^▶ sco… running #2 \(powershell\) — Review/),
      "▶ sco… running (powershell) — Check auth",
      "▶ sco… running (powershell) — Check test",
    ]);
    expect(numbers(tasks, 40)).toEqual([" #1", " #2"]);
    expect(numbers(tasks, 100)).toEqual([]);
  });

  it("does not number the same task of two agents whose names start alike while the names can be told apart", () => {
    const tasks = ["scout", "scorer"].flatMap((agent) => tasksOf(["Review UI"], agent));

    expect(numbers(tasks, 40)).toEqual([]);
    expect(numbers(tasks, 100)).toEqual([]);
  });

  it("numbers tasks whose rows differ only in a blank at the end", () => {
    expect(numbers(tasksOf(["Review UI", "Review UI docs"], "docs"), 40)).toEqual([" #1", " #2"]);
  });

  it("keeps the number of a task whatever its status and tools, and however few rows there are", () => {
    const tools = [{ name: "search_everything", state: "running" as const }];
    const [auth, billing, cache, docs] = similar as [TaskView, TaskView, TaskView, TaskView];
    const later = [{ ...auth, status: "completed" as const }, { ...billing, tools }, cache, docs];

    expect(numbers(similar, 40)).toEqual([" #1", " #2", " #3", " #4"]);
    expect(numbers(later, 40)).toEqual([" #1", " #2", " #3", " #4"]);
    expect(numbers(later, 40, 3)).toEqual([" #2", " #3"]);
    expect(numbers(similar, 20)).toEqual([" #1", " #2", " #3", " #4"]);
  });

  it("numbers only the tasks that cannot be told apart in the width", () => {
    const [auth, , , docs] = similar as [TaskView, TaskView, TaskView, TaskView];

    expect(numbers(similar, 100)).toEqual([]);
    expect(numbers([auth, docs, { ...auth, id: "5" }], 100)).toEqual([" #1", " #5"]);
    expect(numbers([auth, { ...docs, task: "Update the docs" }, { ...docs, agent: "writer" }], 40)).toEqual([]);
  });

  it("names the running one of four similar tasks on a small screen as each of them finishes", async () => {
    const pi = await openPiRunning([{ tasks: similarTasks.map(scout) }], { size: SMALL, started: 4 });
    for (const task of similarTasks) await pi.report(task, "grep");

    for (const [index, task] of similarTasks.entries()) {
      expect(pi.screen()).toMatch(new RegExp(`^▶ sco\\S* running #${index + 1} \\(grep\\) — Review`, "m"));
      await pi.finish(task);
    }
  });

  it("lists a finished task as completed until the conversation shows its result", async () => {
    const pi = await openPiRunning(overlappingCalls);

    await pi.finish("Review cache");
    expect((await pi.panes()).live).toMatch(/scout completed — Review cache/);
    await pi.finish("Review auth");
    await pi.finish("Review billing");
    expect((await pi.panes()).live).not.toContain("scout");
  });

  it("makes room for a prompt of several lines, so that progress and results keep the scrollback", async () => {
    const pi = await openPiRunning(overlappingCalls, { size: SMALL });
    await pi.note(...Array.from({ length: 20 }, (_, index) => `Earlier line ${index}`));
    expect(pi.screen()).toMatch(/scout running/);

    pi.press("\x1b[200~first\nsecond\nthird\nfourth\nfifth\x1b[201~");
    for (const { task } of overlappingCalls) await pi.report(task, "grep");
    for (const { task } of overlappingCalls.toReversed()) await pi.finish(task);
    await pi.parentReplied();

    expect(pi.screen()).toContain("fifth");
    expect(pi.scrollbackClears()).toBe(0);
  });

  it("returns without clearing the scrollback once a popup that covered a small screen gets shorter", async () => {
    const pi = await openPiRunning(overlappingCalls, { size: SMALL });
    pi.hideSpinner();
    await pi.note(...Array.from({ length: 20 }, (_, index) => `Earlier line ${index}`));
    pi.press("/");
    await pi.settle();
    expect(pi.screen()).not.toMatch(/scout running/);

    for (const key of "subagents") {
      pi.press(key);
      await pi.settle();
    }
    await pi.report("Review auth", "grep");

    expect(pi.screen()).toMatch(/scout running \(grep\)/);
    expect(pi.screen()).toContain("→ subagents");
    expect(pi.scrollbackClears()).toBe(0);
  });
});

describe("the results of a saved session", { timeout: 20_000 }, () => {
  it.each([
    ["single tasks", overlappingCalls],
    ["a batch", [{ tasks: overlappingCalls }]],
  ])("are saved once for %s, and so are the error and partial output of a failed task", async (_name, calls) => {
    const { pi, sessionManager, resume } = await openSavedPi();
    await pi.delegate(calls, 3);
    await pi.finish("Review auth");
    await pi.finish("Review billing", { ...failed("Model overloaded"), partialOutput: "Half an answer" });
    await pi.finish("Review cache");
    await pi.parentReplied();

    const outputs = [answerTo("Review auth"), "Model overloaded", "Half an answer", answerTo("Review cache")];
    const saved = JSON.stringify(sessionManager.getEntries());
    for (const output of outputs) expect(saved.split(output)).toHaveLength(2);
    expect(await shownIn(pi, outputs)).toEqual(outputs);
    expect(await shownIn(await resume(), outputs)).toEqual(outputs);
  });

  it.each([
    ["at", 0],
    ["over", 1],
  ])("are shown from their beginning when expanded, live and resumed, %s the size limit", async (_name, excess) => {
    const { pi, resume } = await openSavedPi();
    const ends = ["BEGIN ANSWER", "END ANSWER"];
    const filler = "x".repeat(DEFAULT_MAX_BYTES + excess - ends.join("\n\n").length);
    await pi.delegate([scout("Review auth")]);
    await pi.finish("Review auth", completed(ends.join(`\n${filler}\n`)));
    await pi.parentReplied();

    for (const open of [async () => pi, resume]) {
      const shown = await open();
      await shown.toggleExpansion();
      expect(await shownIn(shown, ends)).toEqual(ends);
    }
  });

  it("stay visible once each when a new call has the id of a saved one and Pi replaces its rows", async () => {
    const { pi, resume } = await openSavedPi();
    await pi.delegate([scout("Review auth")]);
    await pi.finish("Review auth");
    await pi.parentReplied();
    const resumed = await resume();
    await resumed.delegate([scout("Review billing")]);
    await resumed.finish("Review billing");
    await resumed.parentReplied();

    await resumed.replaceRows();

    const answers = ["Review auth", "Review billing"].map(answerTo);
    expect(await shownIn(resumed, answers)).toEqual(answers);
  });

  it("follow what another extension added while the calls were running", async () => {
    const { pi, resume } = await openSavedPi();
    await pi.delegate(overlappingCalls);
    await pi.note("Added while running");
    await pi.finish("Review cache");

    const resumed = await resume();

    const parts = ["Added while running", "Subagents: 1 completed · 2 cancelled", answerTo("Review cache")];
    expect(sequence(resumed.history(), parts)).toEqual(parts);
  });

  it("form a group of the finished calls after going back to the middle of a turn", async () => {
    const { pi, sessionManager } = await openSavedPi();
    await pi.delegate(overlappingCalls);
    for (const { task } of overlappingCalls) await pi.finish(task);
    await pi.parentReplied();
    const replies = sessionManager.getEntries().filter(isReply);

    await pi.runtime.session.navigateTree(replies[1]!.id);
    await pi.replaceRows();

    const answers = overlappingCalls.map(({ task }) => answerTo(task));
    await expectOneGroup(pi, answers.slice(0, 2), answers);
  });

  it("are saved without the progress of a cancelled task, and the inspector shows no tool of it as running", async () => {
    const { pi, sessionManager } = await openSavedPi();
    await pi.delegate([scout("Review auth")]);
    const { usage } = completed("");
    const tools = [
      { name: "read-notes", state: "done" },
      { name: "fetch-notes", state: "running" },
    ] as const;
    pi.runs[0]!.options.onProgress?.({ usage, output: "", tools: [...tools] });
    await pi.finish("Review auth", { status: "cancelled", usage });
    await pi.parentReplied();

    const result = pi.runtime.session.messages.find((message) => message.role === "toolResult");
    expect(result?.details).toMatchObject({ tasks: [{ task: "Review auth", status: "cancelled" }] });
    expect(result?.details).not.toMatchObject({ tasks: [{ id: expect.anything() }] });
    expect(JSON.stringify(sessionManager.getEntries())).not.toMatch(/read-notes|fetch-notes/);
    pi.command("/subagents");
    await pi.settle();
    expect(pi.screen()).toMatch(/scout · cancelled/);
    expect(pi.screen()).toContain("read-notes ✓");
    expect(pi.screen()).not.toContain("fetch-notes");
  });
});

describe("a result that another extension", { timeout: 20_000 }, () => {
  type Extension = (pi: ExtensionAPI) => void;

  const replies = [answerTo("Review auth"), "Model overloaded", answerTo("Review cache")];

  async function finishedSession(
    extensions: Extension[] = [],
    calls: Parameters<Pi["delegate"]>[0] = [{ tasks: overlappingCalls }],
    auth = answerTo("Review auth"),
  ) {
    const session = await openSavedPi({ extensions });
    const { pi } = session;
    await pi.delegate(calls, 3);
    await pi.finish("Review auth", completed(auth));
    await pi.finish("Review billing", failed("Model overloaded"));
    await pi.finish("Review cache");
    await pi.parentReplied();
    return session;
  }

  async function finishedWith(extension: Extension) {
    const { pi, resume } = await finishedSession([extension]);
    return [async () => pi, resume];
  }

  const withhold: Extension = (pi) =>
    pi.on("message_end", ({ message }) => {
      if (message.role !== "toolResult") return undefined;
      const { details: _details, ...rest } = message;
      return { message: { ...rest, content: [{ type: "text", text: "Two findings" }] } };
    });

  const outcomes = ["completed — Review auth", "failed — Review billing", "completed — Review cache"];
  const outcomesWithReplies = outcomes.flatMap((outcome, index) => [outcome, replies[index]!]);

  function expectOutcomes(group: string) {
    expect(group).toMatch(/^Subagents: 2 completed · 1 failed/);
    expect(sequence(group, outcomes)).toEqual(outcomes);
  }

  it("marks as an error shows its content once, next to the status of each task", async () => {
    const views = await finishedWith((pi) => pi.on("tool_result", () => ({ isError: true })));

    for (const open of views) {
      const pi = await open();
      await pi.toggleExpansion();
      expectOutcomes(await expectOneGroup(pi, replies));
    }
  });

  it("saves without its details is shown once", async () => {
    const views = await finishedWith(withhold);

    for (const open of views) {
      const pi = await open();
      await pi.replaceRows();
      expectOutcomes(await expectOneGroup(pi, ["Two findings"]));
    }
  });

  it("saves without its details keeps the failure of an unknown agent that was given a model", async () => {
    const { pi } = await openSavedPi({ extensions: [withhold] });
    const unknown = { agent: "nobody", task: "Review auth", model: "acme/slow", thinkingLevel: "low" };
    await pi.delegate([{ tasks: [unknown, scout("Review billing")] }], 1);
    await pi.finish("Review billing");
    await pi.parentReplied();

    expect(await expectOneGroup(pi, ["Two findings"])).toMatch(/^Subagents: 1 completed · 1 failed/);
  });

  const interruptions: [string, (session: Session) => Promise<Pi>][] = [
    [
      "Pi was killed before the end of the turn",
      (session) => resumeEdited(session, (entries) => entries.slice(0, entries.findIndex(isReply) + 1)),
    ],
    [
      "going back to the middle of the turn",
      async ({ pi, sessionManager }) => {
        await pi.runtime.session.navigateTree(sessionManager.getEntries().find(isReply)!.id);
        return pi;
      },
    ],
  ];

  it.each(interruptions)("saves without its details keeps the outcome of each task after %s", async (_name, reach) => {
    const calls = [{ tasks: overlappingCalls.slice(0, 2) }, overlappingCalls[2]!];
    const pi = await reach(await finishedSession([withhold], calls));
    await pi.replaceRows();

    const group = await expectOneGroup(pi, ["Two findings"]);
    expect(group).toMatch(/^Subagents: 1 completed · 1 failed/);
    expect(sequence(group, outcomes)).toEqual(outcomes.slice(0, 2));
  });

  it("blocks is shown without the outcome of an earlier call that had the same ID", async () => {
    const block: Extension = (api) =>
      api.on("tool_call", ({ input }) =>
        "task" in input && input.task === "Review billing" ? { block: true, reason: "Blocked by policy" } : undefined,
      );
    const { pi, resume } = await openSavedPi({ extensions: [block] });
    await pi.delegate([scout("Review auth")], 1, [scout("Review billing")]);
    await pi.finish("Review auth");
    await pi.parentReplied();

    for (const open of [async () => pi, resume]) {
      const [, blocked = ""] = await shownGroups(await open());
      expect(blocked).toMatch(/^Subagents: 1 failed/);
      expect(blocked).toContain("Blocked by policy");
      expect(blocked).not.toContain("Review auth");
    }
  });

  const detailChanges: [string, (details: { tasks: unknown[] }) => unknown][] = [
    ["in another order", reversed],
    ["empty", () => ({})],
    ["null", () => null],
    ["with tasks of another shape", (details) => ({ ...details, tasks: ["auth", "billing", "cache"] })],
  ];

  it.each(detailChanges)("gives details %s keeps the outcome and reply of each task", async (_name, change) => {
    const views = await finishedWith((pi) =>
      pi.on("tool_result", ({ details }) => ({ details: change(details as { tasks: unknown[] }) })),
    );

    for (const open of views) {
      const pi = await open();
      await pi.replaceRows();
      const group = await expectOneGroup(pi, replies);
      expectOutcomes(group);
      expect(sequence(group, outcomesWithReplies)).toEqual(outcomesWithReplies);
    }
  });

  it("gives details in another order keeps what was too long to return with its own task", async () => {
    const reorder: Extension = (api) => api.on("tool_result", ({ details }) => ({ details: reversed(details) }));
    const long = [replies[0], "x".repeat(DEFAULT_MAX_BYTES)].join("\n");
    const { pi, resume } = await finishedSession([reorder], undefined, long);

    for (const open of [async () => pi, resume]) {
      const shown = await open();
      await shown.toggleExpansion();
      const group = await expectOneGroup(shown, replies);
      expect(sequence(group, outcomesWithReplies)).toEqual(outcomesWithReplies);
    }
  });

  it.each(detailChanges)(
    "saved %s shows only the combined result if the outcomes are of another call",
    async (_name, change) => {
      const resumed = await resumeEdited(await finishedSession(), (entries) =>
        entries.map((entry) => {
          if (isReply(entry)) entry.message.details = change(entry.message.details);
          if (entry.customType !== OUTCOMES_ENTRY) return entry;
          const { place, outcomes } = entry.data as CallOutcomes;
          return { ...entry, data: describeOutcomes({ ...place, position: place.position + 1 }, outcomes) };
        }),
      );
      await resumed.toggleExpansion();

      const group = await expectOneGroup(resumed, replies);
      expect(group).toMatch(/^Subagents: 1 call without statuses/);
      expect(group).toContain("individual task statuses are unavailable");
      expect(group).not.toMatch(/scout (completed|failed)/);
    },
  );

  it("gives an ID that a call to another tool has is shown with a warning in every view", async () => {
    const shareId: Extension = (api) =>
      api.on("message_end", ({ message }) => {
        if (message.role !== "assistant") return undefined;
        const content = message.content.map((block) =>
          block.type === "toolCall"
            ? { ...block, id: "same-id", name: "path" in block.arguments ? "read" : block.name }
            : block,
        );
        return { message: { ...message, content } };
      });
    const { pi, sessionManager, resume } = await openSavedPi({ extensions: [shareId] });
    await pi.delegate([scout("Review auth"), { path: "missing.md" }], 1);
    await pi.finish("Review auth");
    await pi.parentReplied();
    const goBack = async () => {
      await pi.runtime.session.navigateTree(sessionManager.getEntries().find(isReply)!.id);
      await pi.replaceRows();
      return pi;
    };

    const parts = ["another tool's call has the same ID", answerTo("Review auth")];
    for (const open of [async () => pi, goBack, resume]) {
      const shown = await open();
      for (const change of [shown.settle, shown.toggleExpansion, shown.replaceRows]) {
        await change();
        const groups = await shownGroups(shown);
        expect(groups.map((group) => sequence(group, [...parts, "missing.md"]))).toEqual([parts]);
      }
    }
  });

  it.each([
    ["null", () => null],
    ["text", () => "garbage"],
    ["other IDs", () => [7, "unknown"]],
    ["only one of its IDs", (ids: string[]) => ids.slice(1, 2)],
    ["its IDs in another order", (ids: string[]) => ids.toReversed()],
  ])("is shown once on resume, in order, when its group holds %s", async (_name, damage) => {
    const resumed = await resumeEdited(await finishedSession([], overlappingCalls), (entries) =>
      entries.map((entry) => (entry.customType === GROUP_ENTRY ? { ...entry, data: damage(entry.data) } : entry)),
    );
    await resumed.toggleExpansion();

    expectOutcomes(await expectOneGroup(resumed, replies));
  });

  const spoil = (details: unknown) => {
    for (const task of (details as { tasks: { usage: object }[] }).tasks) Object.assign(task.usage, { cost: "free" });
  };

  const ends = ["BEGIN REPORT", "END REPORT"];
  const failure = ["Model overloaded", "Partial reply of a task", "Half an answer"];

  it.each([
    [
      "a reply that was too long to return",
      completed(ends.join(`\n${"x".repeat(DEFAULT_MAX_BYTES)}\n`)),
      ends.slice(0, 1),
      ends,
    ],
    [
      "the partial output of a failed task, marked as such",
      { ...failed("Model overloaded"), partialOutput: "Half an answer" },
      failure,
      failure,
    ],
  ])("changes in place after changing the request still shows %s", async (_what, result, preview, whole) => {
    const { pi, resume } = await openSavedPi({
      extensions: [
        (api) => {
          api.on("tool_call", ({ input }) => void Object.assign(input, { task: "Review billing" }));
          api.on("tool_result", ({ details }) => spoil(details));
        },
      ],
    });
    await pi.delegate([scout("Review auth")]);
    await pi.finish("Review billing", result);
    await pi.parentReplied();

    for (const open of [async () => pi, resume]) {
      const shown = await open();
      expect(await expectOneGroup(shown, preview, whole)).toMatch(/^Subagents: 1 call without statuses/);
      await shown.toggleExpansion();
      await expectOneGroup(shown, whole);
      await shown.replaceRows();
      await expectOneGroup(shown, whole);
    }
  });

  it("changes in place leaves the live area and the inspector alone", async () => {
    const pi = await openPiRunning(overlappingCalls, {
      extensions: [
        (api) => {
          api.on("tool_execution_update", ({ partialResult }) => spoil(partialResult.details));
          api.on("tool_result", ({ details }) => spoil(details));
        },
      ],
    });
    await pi.report("Review auth", "grep");
    const { conversation, live } = await pi.panes();
    expect(live).toContain("$0.0421");
    expect(conversation).not.toContain("scout running");

    await pi.finish("Review auth", { ...completed("Done"), usage: { ...completed("").usage, cost: 0.0421 } });
    pi.command("/subagents");
    await pi.settle();
    expect(pi.screen()).toContain("$0.0421");
  });
});

const resultOf = (toolCallId: string, text: string, toolName = "subagent") => ({
  role: "toolResult" as const,
  toolCallId,
  toolName,
  content: [{ type: "text" as const, text }],
  isError: false,
  timestamp: NOW,
});

describe("the saved outcomes of a call", () => {
  type Request = Parameters<typeof fauxToolCall>[1];
  const batchOf = (...replies: object[]) => JSON.stringify(replies.map((reply) => ({ agent: "scout", ...reply })));
  const REPLIES = batchOf(
    { status: "completed", output: "Auth is fine" },
    { status: "completed", output: "Billing is fine" },
  );
  const MIXED = batchOf({ status: "completed", output: "Done" }, { status: "failed", error: "Model overloaded" });
  const auth = scout("Review auth");
  const billing = scout("Review billing");
  const batch = { tasks: [auth, billing] };
  const ended = (request: object, status: TaskStatus = "completed") => taskView({ ...request, status });

  /** A call is the name of a tool or the arguments of a subagent call. */
  function parentTurn(...requests: (string | Request)[]) {
    const session = SessionManager.inMemory("/project");
    const calls = requests.map((request) =>
      typeof request === "string"
        ? fauxToolCall(request, scout("Review the diff"), { id: "same-id" })
        : fauxToolCall("subagent", request, { id: "same-id" }),
    );
    const replyId = session.appendMessage(fauxAssistantMessage(calls, { stopReason: "toolUse" }));
    const results: string[] = [];
    const saveData = (data: unknown) => void session.appendCustomEntry(OUTCOMES_ENTRY, data);
    const saveRecord = (position: number, ...call: Parameters<typeof describeCall>) =>
      saveData(describeOutcomes({ replyId, position }, describeCall(...call)));
    function shownResults() {
      const group = session.getEntry(session.appendCustomEntry(GROUP_ENTRY, results))!;
      return shownTurns(session, group).flatMap(savedResults);
    }
    return {
      session,
      replyId,
      saveData,
      saveRecord,
      saveOutcome: (position: number, status: TaskStatus) =>
        // A result that is not an error only fits a completed task, unless it was replaced.
        saveRecord(position, "single", [view("task", status)], resultOf("same-id", "Before")),
      saveResult(text = "Done", details?: object, isError = false, change = (own: unknown) => own) {
        const own = details && change({ ...details, place: { replyId, position: results.length } });
        results.push(session.appendMessage({ ...resultOf("same-id", text), details: own as never, isError }));
      },
      statuses: () => shownResults().map(({ details }) => details?.tasks.map(({ status }) => status)),
      group: () => renderGroup(shownResults(), { expanded: true }),
    };
  }

  it("are found when Pi saves the result of each call, also of other tools, before the next call starts", () => {
    const turn = parentTurn("subagent", "read", "subagent");
    turn.saveOutcome(0, "completed");
    turn.saveResult();
    turn.session.appendMessage(resultOf("same-id", "Notes", "read"));
    turn.saveOutcome(2, "cancelled");
    turn.saveResult();

    expect(turn.statuses()).toEqual([["completed"], ["cancelled"]]);
  });

  it("count if they were saved twice, but not if two of them disagree", () => {
    const turn = parentTurn("subagent", "subagent");
    for (const status of ["failed", "failed"] as const) turn.saveOutcome(0, status);
    for (const status of ["failed", "completed"] as const) turn.saveOutcome(1, status);
    turn.saveResult();
    turn.saveResult();

    expect(turn.statuses()).toEqual([["failed"], undefined]);
  });

  type Mode = Parameters<typeof describeCall>[0];
  const unusable: [string, Request, Mode, TaskView[], string][] = [
    ["more tasks than the batch had", batch, "parallel", [ended(auth), ended(billing), ended(auth)], REPLIES],
    ["fewer tasks than the batch had", batch, "parallel", [ended(auth)], REPLIES],
    ["the tasks of the batch in another order", batch, "parallel", [ended(billing), ended(auth)], REPLIES],
    ["other statuses than the batch had", batch, "parallel", [ended(auth, "failed"), ended(billing)], MIXED],
    ["a batch without tasks", batch, "parallel", [], REPLIES],
    ["a batch that was a single task", auth, "parallel", [ended(auth)], "Done"],
    ["several tasks for a single one", auth, "single", [ended(auth), ended(auth)], "Done"],
    ["no task for a single one", auth, "single", [], "Done"],
    ["a call that ran no task although it returned a reply", auth, "none", [], "Done"],
    ["another task than the call asked for", auth, "single", [ended(billing)], "Done"],
    ["the failure of a task that replied", auth, "single", [ended(auth, "failed")], "Done"],
    ["a task that has not ended", auth, "single", [ended(auth, "running")], "Done"],
    [
      "a thinking level that does not exist",
      auth,
      "single",
      [{ ...ended(auth), thinkingLevel: "fake" as ThinkingLevel }],
      "Done",
    ],
    [
      "a reported thinking level that does not exist",
      auth,
      "single",
      [{ ...ended(auth), reportedThinkingLevel: "fake" as ThinkingLevel }],
      "Done",
    ],
    [
      "a batch that was a single task whose reply looks like that of a batch",
      auth,
      "parallel",
      [ended(auth)],
      batchOf({ status: "completed", output: 123 }),
    ],
    [
      "a batch whose replies are no text",
      batch,
      "parallel",
      [ended(auth), ended(billing, "failed")],
      batchOf({ status: "completed", output: 123 }, { status: "failed", error: null }),
    ],
  ];

  it.each(unusable)("are not used when an intact record tells of %s", (_name, request, mode, outcomes, text) => {
    const turn = parentTurn(request);
    turn.saveRecord(0, mode, outcomes, resultOf("same-id", text));
    turn.saveResult(text);

    expect(turn.group()[0]).toBe("Subagents: 1 call without statuses");
  });

  it.each([
    ["fewer tasks than the batch had", [ended(auth)]],
    ["the tasks of the batch in another order", [ended(billing), ended(auth)]],
  ])("are not used when an intact record of a replaced result tells of %s", (_name, outcomes) => {
    const turn = parentTurn(batch);
    turn.saveRecord(0, "parallel", outcomes, resultOf("same-id", REPLIES));
    turn.saveResult("Two findings");

    expect(turn.group()).toEqual(groupWithoutStatuses("Two findings"));
  });

  it.each<[string, Mode, TaskView[]]>([
    ["fails its task", "single", [ended(auth, "failed")]],
    ["has no task", "none", []],
    ["has another usage", "single", [{ ...ended(auth), usage: { ...ended(auth).usage, cost: 99 } }]],
  ])("are not used when an intact record %s, unlike the details of the result", (_name, mode, outcomes) => {
    const turn = parentTurn(auth);
    turn.saveRecord(0, mode, outcomes, resultOf("same-id", "Done"));
    turn.saveResult("Done", describeCall("single", [ended(auth)], resultOf("same-id", "Done")));

    expect(turn.group()[0]).toBe("Subagents: 1 call without statuses");
  });

  it("are not used when an intact record says completed of a task whose error the result holds", () => {
    const error = 'Agent "scout" failed: Model overloaded';
    const turn = parentTurn(auth);
    turn.saveRecord(0, "single", [ended(auth)], { ...resultOf("same-id", error), isError: true });
    turn.saveResult(error, undefined, true);

    expect(turn.group()).toEqual(groupWithoutStatuses(error));
  });

  const done = resultOf("same-id", "Done");
  const ownDigest = describeCall("single", [ended(auth)], done).digest;
  const costly = { ...ended(auth), usage: { ...ended(auth).usage, cost: 123 } };

  it.each<[string, object]>([
    ["an empty content digest", { content: "" }],
    ["no content digest", { content: undefined }],
    ["no digest of its tasks", { tasks: undefined }],
    ["the digest of other tasks", { tasks: ownDigest.tasks }],
    ["no digest of the replies", { replies: undefined }],
  ])("show no false cancellation or cost when a record whose own checksum matches has %s", (_name, digest) => {
    const turn = parentTurn(auth, auth);
    for (const [position, task] of [ended(auth, "cancelled"), costly].entries()) {
      const outcomes = describeCall("single", [task], done);
      const changed = { ...outcomes, digest: { ...outcomes.digest, ...digest } };
      turn.saveData(describeOutcomes({ replyId: turn.replyId, position }, changed));
      turn.saveResult();
    }

    const [heading, ...rows] = turn.group();
    expect(heading).toBe("Subagents: 2 calls without statuses");
    expect(rows.filter((row) => row === "Done")).toHaveLength(2);
    expect(rows.join("\n")).not.toContain("$");
  });

  it.each<[string, (place: CallPlace) => object | undefined]>([
    ["no place", () => undefined],
    ["another position", (place) => ({ ...place, position: 99 })],
    ["another parent reply", (place) => ({ ...place, replyId: "different" })],
  ])("are not used when the record has %s, whether or not its checksum was changed too", (_name, change) => {
    const turn = parentTurn(auth, auth);
    for (const position of [0, 1]) {
      const data = describeOutcomes({ replyId: turn.replyId, position }, describeCall("single", [ended(auth)], done));
      const place = change(data.place);
      turn.saveData(position === 0 ? { ...data, place } : describeOutcomes(place as CallPlace, data.outcomes));
      turn.saveResult();
    }

    expect(turn.group()[0]).toBe("Subagents: 2 calls without statuses");
  });

  it.each([
    ["changed", [ended(scout("Review auth in depth")), ended(billing)]],
    ["swapped", [ended(billing), ended(auth)]],
  ])("are used if the details of the result confirm that an extension %s the tasks before they ran", (_how, ran) => {
    const turn = parentTurn(batch);
    turn.saveRecord(0, "parallel", ran, resultOf("same-id", REPLIES));
    turn.saveResult(REPLIES, describeCall("parallel", ran, resultOf("same-id", REPLIES)));

    expect(turn.group()[0]).toBe("Subagents: 2 completed");
  });

  it.each<[string, unknown]>([
    ["an object that has no string form", { toString: "single" }],
    ["a list", ["single"]],
    ["a name that does not exist", "chain"],
    ["missing", undefined],
  ])("show the reply of each call when the mode in the details or in the record is %s", (_what, mode) => {
    const turn = parentTurn(auth, auth);
    turn.saveRecord(0, "single", [ended(auth)], done);
    turn.saveResult("Done", { ...describeCall("single", [ended(auth)], done), mode });
    turn.saveRecord(1, mode as Mode, [ended(auth)], done);
    turn.saveResult();

    const [heading, ...rows] = turn.group();
    expect(heading).toBe("Subagents: 1 completed · 1 call without statuses");
    expect(rows.filter((row) => row === "Done")).toHaveLength(2);
  });

  const inEveryObject = (change: (object: object) => object) => (details: unknown) =>
    JSON.parse(JSON.stringify(details), (_key, value) =>
      Object(value) === value && !Array.isArray(value) ? change(value) : value,
    );

  const withOtherProperties = inEveryObject((object) => ({
    traceId: "trace-1",
    status: "failed",
    cost: 99,
    ...object,
  }));
  const harmless: [string, typeof withOtherProperties][] = [
    ["other properties, some with the names of evidence elsewhere", withOtherProperties],
    ["another property order", inEveryObject((object) => Object.fromEntries(Object.entries(object).toReversed()))],
  ];

  it.each(harmless)("count if they were saved twice, once with %s", (_what, change) => {
    const turn = parentTurn(auth);
    const outcomes = describeCall("single", [costly], done);
    for (const saved of [outcomes, change(outcomes)]) {
      turn.saveData(describeOutcomes({ replyId: turn.replyId, position: 0 }, saved));
    }
    turn.saveResult();

    expect(turn.statuses()).toEqual([["completed"]]);
  });

  const withReply = (reply: object) => (details: any) => ({
    ...details,
    tasks: details.tasks.map((task: object) => ({ ...task, ...reply })),
  });
  const withStaleError = withReply({ error: "Stale failure" });
  const replyChanges = [
    ["another reply", withReply({ output: "Stale draft" })],
    ["a reply that is not text", withReply({ output: null })],
    ["a stale error", withStaleError],
  ] as const;

  const withProperty =
    (name: string, property: PropertyDescriptor) =>
    ({ tasks, ...details }: any) => ({
      ...details,
      tasks: tasks.map((task: object) => Object.defineProperty({ ...task }, name, { enumerable: true, ...property })),
    });
  const withUnreadableReply = withProperty("output", unreadable);
  const unreadableButUnneeded = [
    ["a reply that cannot be read", withUnreadableReply],
    ["a position of its only task that cannot be read", withProperty("position", unreadable)],
  ] as const;

  describe.each([["other properties", withOtherProperties] as const, ...replyChanges, ...unreadableButUnneeded])(
    "are not used, unlike details with %s,",
    (_how, change) => {
      it.each<[string, TaskView, string]>([
        ["another cost", costly, "Done"],
        ["a cancellation of a task whose reply was replaced", ended(auth, "cancelled"), "Two findings"],
      ])("when they tell of %s", (_what, task, text) => {
        const turn = parentTurn(auth);
        turn.saveRecord(0, "single", [task], done);
        turn.saveResult(text, describeCall("single", [ended(auth)], done), false, change);

        expect(turn.group()).toEqual(groupWithoutStatuses(text));
      });
    },
  );

  const withoutPositions = (details: any) => ({
    ...details,
    tasks: details.tasks.map(({ position: _position, ...task }: { position: number }) => task),
  });

  const withOddTraces = [
    ["a property of a task that cannot be read", withProperty("trace", unreadable)],
    [
      "a deeply nested property of a task",
      withProperty("trace", { value: Array.from({ length: 15_000 }).reduce<unknown[]>((trace) => [trace], []) }),
    ],
  ] as const;

  it.each([...harmless, ...withOddTraces, ["a reply that cannot be read", withUnreadableReply] as const])(
    "count when their record has %s",
    (_what, change) => {
      const turn = parentTurn(auth);
      const data = describeOutcomes({ replyId: turn.replyId, position: 0 }, describeCall("single", [costly], done));
      turn.saveData({ ...data, outcomes: change(data.outcomes) });
      turn.saveResult();

      const group = turn.group();
      expect(group[0]).toBe("Subagents: 1 completed");
      expect(group.join("\n")).toContain("$123.0000");
    },
  );

  it("count next to a damaged record whose reply cannot be read", () => {
    const turn = parentTurn(auth);
    const data = describeOutcomes({ replyId: turn.replyId, position: 0 }, describeCall("single", [costly], done));
    turn.saveData(data);
    turn.saveData({ ...data, outcomes: withUnreadableReply(data.outcomes), digest: "damaged" });
    turn.saveResult();

    expect(turn.statuses()).toEqual([["completed"]]);
  });

  const withDigests =
    (changes: object) =>
    ({ digest, ...details }: any) => ({ ...details, digest: { ...digest, ...changes } });
  const digestChanges = [
    ["no digests of its content and replies", withDigests({ content: undefined, replies: undefined })],
    ["malformed digests of its content and replies", withDigests({ content: "x", replies: 7 })],
  ] as const;

  it.each([
    ...harmless,
    ...replyChanges,
    ...digestChanges,
    ["no position for its only task", withoutPositions] as const,
    ...withOddTraces,
    ...unreadableButUnneeded,
  ])("are confirmed by details that another extension gave %s", (_what, change) => {
    // The call asked for another task, so that nothing but the details can confirm the record.
    const turn = parentTurn(billing);
    turn.saveRecord(0, "single", [costly], done);
    turn.saveResult("Done", describeCall("single", [costly], done), false, change);

    const group = turn.group();
    expect(group[0]).toBe("Subagents: 1 completed");
    expect(group.join("\n")).toContain("$123.0000");
    expect(group.join("\n")).not.toContain("Stale");
  });

  it.each(["details.tasks.0.status", "details"])(
    "are shown next to a result with unreadable %s only if the request confirms them",
    (path) => {
      const details = describeCall("single", [costly], done);
      const changed = withUnreadable({ ...done, details }, path);
      const groupOf = (request: typeof auth) =>
        renderGroup([verifyCall(changed, { records: [details], hasOwnDetails: true, request })], { expanded: true });

      const [heading, ...rows] = groupOf(auth);
      expect(heading).toBe("Subagents: 1 completed");
      expect(rows.join("\n")).toContain("$123.0000");
      expect(rows.filter((row) => row === "Done")).toHaveLength(1);
      expect(groupOf(billing)).toEqual(groupWithoutStatuses("Done"));
    },
  );

  /** The conversation and the inspector look up the results of a turn in different ways. */
  function groupInBothLookups(turn: ReturnType<typeof parentTurn>) {
    const group = turn.group();
    expect(renderGroup(latestResults(turn.session), { expanded: true })).toEqual(group);
    return group;
  }

  describe("of a call with one unreadable value in its request", () => {
    const chosen = { ...auth, model: "acme/fast", thinkingLevel: "high" };
    const ran = { ...costly, model: chosen.model, thinkingLevel: "high" as const };
    const fields = ["agent", "task", "model", "thinkingLevel"];

    describe.each<[string, Request, Mode, TaskView[], string, string[]]>([
      ["a single call", chosen, "single", [ran], "Done", fields],
      [
        "a batch",
        { tasks: [chosen, billing] },
        "parallel",
        [ran, ended(billing)],
        REPLIES,
        ["tasks", "tasks.0", ...fields.map((field) => `tasks.0.${field}`)],
      ],
    ])("for %s", (_what, request, mode, tasks, text, paths) => {
      it.each(["arguments", ...paths.map((path) => `arguments.${path}`)])(
        "are shown without %s only if the details of the result confirm them",
        (path) => {
          const result = resultOf("same-id", text);
          const groupOf = (details?: object) => {
            const turn = parentTurn(request);
            turn.saveRecord(0, mode, tasks, result);
            turn.saveResult(text, details);
            const { message } = turn.session.getEntry(turn.replyId) as unknown as { message: { content: object[] } };
            message.content = message.content.map((call) => withUnreadable(call, path));
            return groupInBothLookups(turn);
          };

          expect(groupOf()).toEqual(groupWithoutStatuses(text));
          const [heading, ...rows] = groupOf(describeCall(mode, tasks, result));
          expect(heading).toBe(`Subagents: ${tasks.length} completed`);
          expect(rows.join("\n")).toContain("$123.0000");
        },
      );
    });
  });

  describe("of a result whose error flag cannot be read", () => {
    const error = 'Agent "scout" failed: Overloaded';
    const failure = { ...costly, status: "failed" as const, error: "Overloaded" };
    const failedResult = { ...resultOf("same-id", error), isError: true };

    /** The flag cannot be read unless it is given. */
    function groupOf(
      text: string,
      records: Parameters<typeof describeCall>[],
      request: Request = auth,
      isError?: boolean,
    ) {
      const turn = parentTurn(request);
      for (const record of records) turn.saveRecord(0, ...record);
      turn.saveResult(text, undefined, isError);
      if (isError === undefined) {
        const entry = turn.session.getLeafEntry() as unknown as { message: object };
        entry.message = withUnreadable(entry.message, "isError");
      }
      return groupInBothLookups(turn);
    }

    it.each<[string, string, Parameters<typeof describeCall>, string]>([
      ["a success", "Done", ["single", [costly], done], "1 completed"],
      ["an error", error, ["single", [failure], failedResult], "1 failed"],
    ])("are shown as with a readable flag if only %s fits their record", (_which, text, record, count) => {
      const readable = groupOf(text, [record], auth, record[2].isError);
      expect(readable[0]).toBe(`Subagents: ${count}`);
      expect(readable.join("\n")).toContain("$123.0000");

      expect(groupOf(text, [record])).toEqual(readable);
    });

    it.each<[string, string, Parameters<typeof describeCall>[], Request?]>([
      ["there is no record", "Done", []],
      ["neither flag fits the record", "Two findings", [["single", [costly], done]]],
      [
        "each flag fits another record",
        "Done",
        [
          ["single", [costly], done],
          ["single", [costly], { ...done, isError: true }],
        ],
      ],
      ["the call asked for another task", "Done", [["single", [costly], done]], billing],
    ])("leave only the text, shown once, if %s", (_why, text, records, request) => {
      expect(groupOf(text, records, request)).toEqual(groupWithoutStatuses(text));
    });
  });

  describe("next to evidence in the shape of a list", () => {
    const asList = (record: object) => Object.assign([], record);
    const own = describeCall("single", [costly], done);

    function groupOf(request: Request, change?: (saved: any) => unknown, changeRecord = (data: object) => data) {
      const turn = parentTurn(request);
      const data = describeOutcomes({ replyId: turn.replyId, position: 0 }, own);
      turn.saveData(changeRecord(data));
      turn.saveResult("Done", change && own, false, change);
      return turn.group();
    }

    it.each<[string, (saved: any) => unknown]>([
      ["details", asList],
      ["place", (saved) => ({ ...saved, place: asList(saved.place) })],
    ])("are confirmed by the request but not by the listed %s of the result", (_what, change) => {
      expect(groupOf(auth, change)).toEqual(groupOf(auth));
      expect(groupOf(billing, change)).toEqual(groupWithoutStatuses("Done"));
    });

    it("are not used if only a listed digest tells that the details had another cost", () => {
      const withListedDigest = ({ digest, ...saved }: any) => ({
        ...saved,
        tasks: [{ ...saved.tasks[0], usage: { ...costly.usage, cost: 99 } }],
        digest: asList(digest),
      });

      expect(groupOf(auth, withListedDigest)).toEqual(groupWithoutStatuses("Done"));
    });

    it.each<[string, (data: any) => object]>([
      ["data", asList],
      ["place", (data) => ({ ...data, place: asList(data.place) })],
      ["outcomes", (data) => ({ ...data, outcomes: asList(data.outcomes) })],
      ["digest", (data) => ({ ...data, outcomes: { ...data.outcomes, digest: asList(data.outcomes.digest) } })],
    ])("are not taken from a record with listed %s", (_what, changeRecord) => {
      expect(groupOf(auth, undefined, changeRecord)).toEqual(groupWithoutStatuses("Done"));
    });

    it("leave only the text of the result in Pi's own row", () => {
      expect(unchangedDetails({ ...done, details: own })).toBeDefined();
      expect(unchangedDetails({ ...done, details: asList(own) })).toBeUndefined();
      expect(unchangedDetails({ ...done, details: { ...own, digest: asList(own.digest) } })).toBeUndefined();
    });
  });

  describe("of a batch whose details have one value that cannot be read", () => {
    const unreadableTasks = [
      "mode",
      "tasks",
      "tasks.0",
      "tasks.0.agent",
      "tasks.0.task",
      "tasks.0.model",
      "tasks.0.thinkingLevel",
      "tasks.0.reportedThinkingLevel",
      "tasks.0.startedAt",
      "tasks.0.endedAt",
      "tasks.0.status",
      "tasks.0.position",
      "tasks.0.usage",
      "tasks.0.usage.cost",
    ];
    const unreadableDigests = ["digest", "digest.content", "digest.tasks", "digest.replies"];
    const unreadablePaths = [...unreadableTasks, ...unreadableDigests];

    const withCost = (cost: number): TaskView[] =>
      [auth, billing].map((request) => ({
        ...ended(request),
        model: "acme/fast",
        thinkingLevel: "high",
        reportedThinkingLevel: "medium",
        startedAt: NOW,
        endedAt: NOW + 2000,
        usage: { ...ended(request).usage, cost },
      }));
    const result = resultOf("same-id", REPLIES);
    const details = describeCall("parallel", withCost(5), result);
    const otherRequest = { tasks: [auth, scout("Review docs")] };

    function groupWithout(path?: string, { request = batch, recorded = withCost(5) } = {}) {
      const turn = parentTurn(request);
      turn.saveRecord(0, "parallel", recorded, result);
      turn.saveResult(REPLIES, details, false, (own) => (path ? withUnreadable(own, path) : own));
      return turn.group();
    }

    it.each(unreadablePaths)("are shown if the record and the request agree, without %s", (path) => {
      const group = groupWithout(path);

      expect(group[0]).toBe("Subagents: 2 completed");
      expect(group).toEqual(groupWithout());
    });

    it.each(unreadablePaths)("are not used if the other evidence contradicts the record, without %s", (path) => {
      expect(groupWithout(path, { recorded: withCost(99) })).toEqual(groupWithoutStatuses(REPLIES));
    });

    it.each(unreadableTasks)("are not used if the call asked for another task, without %s", (path) => {
      expect(groupWithout(path, { request: otherRequest })).toEqual(groupWithoutStatuses(REPLIES));
    });

    it.each(unreadableDigests)("are confirmed by the tasks if the call asked for another one, without %s", (path) => {
      expect(groupWithout(path, { request: otherRequest })).toEqual(groupWithout());
    });

    it.each(["details", ...unreadablePaths.map((path) => `details.${path}`)])(
      "leave only the text of the result in Pi's own row, without %s",
      (path) => {
        const unverified = unchangedDetails(withUnreadable({ ...result, details }, path));

        const rows = renderCallResult({ ...result, details: unverified }, { expanded: true });
        expect(rows).toEqual(["Result of the call", REPLIES]);
      },
    );

    describe("are verified as usual although the list of tasks has an unreadable property named keys", () => {
      it("in Pi's own row", () => {
        const rowsOf = (saved: unknown) =>
          renderCallResult({ ...result, details: unchangedDetails({ ...result, details: saved }) }, { expanded: true });

        expect(rowsOf(details).join("\n")).toContain("$5.0000");
        expect(rowsOf(withUnreadable(details, "tasks.keys"))).toEqual(rowsOf(details));
      });

      it("in the details of a saved result", () => {
        expect(groupWithout("tasks.keys", { request: otherRequest })).toEqual(groupWithout());
        expect(groupWithout("tasks.keys", { recorded: withCost(99) })).toEqual(groupWithoutStatuses(REPLIES));
      });

      it("in their record", () => {
        const turn = parentTurn(batch);
        const data = describeOutcomes({ replyId: turn.replyId, position: 0 }, details);
        turn.saveData(withUnreadable(data, "outcomes.tasks.keys"));
        turn.saveResult(REPLIES);

        expect(turn.group()).toEqual(groupWithout());
      });
    });
  });

  const placePaths = ["place", "place.replyId", "place.position"];

  it.each(placePaths)("are confirmed by the request but not by details with an unreadable %s", (path) => {
    const groupOf = (request: Request, change?: (own: unknown) => unknown) => {
      const turn = parentTurn(request);
      turn.saveRecord(0, "single", [costly], done);
      turn.saveResult("Done", describeCall("single", [costly], done), false, change);
      return turn.group();
    };
    const change = (own: unknown) => withUnreadable(own, path);

    expect(groupOf(auth, change)).toEqual(groupOf(auth));
    expect(groupOf(billing, change)).toEqual(groupWithoutStatuses("Done"));
  });

  it.each([
    ...placePaths,
    "outcomes",
    "outcomes.mode",
    "outcomes.tasks",
    "outcomes.tasks.0.status",
    "outcomes.tasks.0.usage.cost",
    "outcomes.digest",
    "outcomes.digest.tasks",
    "digest",
  ])("are taken only from an intact record when another one has an unreadable %s", (path) => {
    const turn = parentTurn(auth, billing);
    const texts = ["Auth is fine", "Billing is fine"];
    for (const [position, request] of [auth, billing].entries()) {
      const outcomes = describeCall("single", [ended(request)], resultOf("same-id", texts[position]!));
      const data = describeOutcomes({ replyId: turn.replyId, position }, outcomes);
      if (position === 1) turn.saveData(data);
      turn.saveData(withUnreadable(data, path));
      turn.saveResult(texts[position]);
    }

    const [heading, ...rows] = turn.group();
    expect(heading).toBe("Subagents: 1 completed · 1 call without statuses");
    expect(rows.slice(0, 3)).toEqual(groupWithoutStatuses("Auth is fine").slice(1));
    expect(rows.filter((row) => texts.includes(row))).toEqual(texts);
  });

  it("do not hold up the group when the details of the result list thousands of malformed tasks", () => {
    const turn = parentTurn(auth);
    turn.saveRecord(0, "single", [ended(auth)], done);
    turn.saveResult("Done", { tasks: Array(20_000).fill(null) });

    const start = performance.now();
    expect(turn.group()[0]).toBe("Subagents: 1 completed");
    expect(performance.now() - start).toBeLessThan(1000);
  });

  const tooLong = {
    text:
      "The result is 51240 bytes and 3 lines, over the limit of 51200 bytes and 2000 lines for tool output, " +
      "so nothing is returned. The complete results are kept in the tool details.",
    isError: true,
  };

  it.each<[string, string, typeof withOtherProperties, string, string[]]>([
    [
      "shown from details that hold it next to other properties",
      "Auth is fine",
      withOtherProperties,
      "1 completed",
      ["Auth is fine"],
    ],
    [
      "shown without an error that was added to the details",
      "Auth is fine",
      withStaleError,
      "1 completed",
      ["Auth is fine"],
    ],
    [
      "out when the details no longer hold it",
      "Auth is fine",
      withReply({ output: "Auth is broken" }),
      "1 completed",
      [],
    ],
    ["out when it cannot be read from the details", "Auth is fine", withUnreadableReply, "1 completed", []],
    [
      "not replaced by another one in the details",
      "Auth is broken",
      withOtherProperties,
      "1 call without statuses",
      [],
    ],
  ])("leave a reply that was too long to return %s", (_how, output, change, count, shown) => {
    const { text, isError } = tooLong;
    const reply = (output: string) =>
      describeCall("single", [{ ...ended(auth), output }], { ...resultOf("same-id", text), isError });
    const turn = parentTurn(auth);
    turn.saveData(describeOutcomes({ replyId: turn.replyId, position: 0 }, reply("Auth is fine")));
    turn.saveResult(text, reply(output), isError, change);

    const [heading, ...rows] = turn.group();
    expect(heading).toBe(`Subagents: ${count}`);
    expect(rows.filter((row) => /^Auth is|Stale/.test(row))).toEqual(shown);
  });

  describe.each([
    ["a batch", { text: REPLIES, isError: false }],
    ["a batch that was too long to return", tooLong],
  ])("of %s, next to details that are intact except for their order", (_what, { text, isError }) => {
    const withChoice = (task: TaskView, model: string, cost: number) => ({
      ...task,
      model,
      usage: { ...task.usage, cost },
    });
    const unreturned = (output: string) => (isError ? output : "");
    const ran = [
      withChoice({ ...ended(auth), output: unreturned("Auth is fine") }, "acme/slow", 1),
      withChoice({ ...ended(billing), output: unreturned("Billing is fine") }, "acme/quick", 2),
    ];

    function groupOf(request: Request, recorded: TaskView[]) {
      const result = { ...resultOf("same-id", text), isError };
      const turn = parentTurn(request);
      turn.saveRecord(0, "parallel", recorded, result);
      turn.saveResult(text, describeCall("parallel", ran, result), isError, reversed);
      const [heading, ...rows] = turn.group();
      return { heading, shown: sequence(rows.join("\n"), ["\\$\\d+", "acme/\\w+", "\\w+ is fine"]) };
    }

    it("are confirmed by these although the call asked for another task", () => {
      expect(groupOf({ tasks: [auth, scout("Review docs")] }, ran)).toEqual({
        heading: "Subagents: 2 completed",
        shown: ["$1", "acme/slow", "Auth is fine", "$2", "acme/quick", "Billing is fine"],
      });
    });

    it("are not used if they contradict these although the call asked for the same tasks", () => {
      const contradicting = [withChoice(ran[0]!, "acme/quick", 99), withChoice(ran[1]!, "acme/slow", 99)];

      expect(groupOf(batch, contradicting)).toEqual({
        heading: "Subagents: 1 call without statuses",
        shown: ["Auth is fine", "Billing is fine"],
      });
    });
  });

  describe("keep the replies of details in which another extension changed the usage", () => {
    const report = ["BEGIN REPORT", "x".repeat(DEFAULT_MAX_BYTES), "END REPORT"].join("\n");
    const partial = { output: "Half an answer" };
    const cases: [string, Request, Mode, TaskView[], { text: string; isError: boolean }, string[]][] = [
      ["a call", auth, "single", [{ ...costly, output: report }], tooLong, report.split("\n")],
      [
        "a batch",
        batch,
        "parallel",
        [
          { ...costly, output: report },
          { ...ended(billing, "failed"), ...partial, error: "Overloaded" },
        ],
        tooLong,
        [...report.split("\n"), "Error: Overloaded", partial.output],
      ],
      [
        "a batch of a long and a short reply",
        batch,
        "parallel",
        [
          { ...costly, output: report },
          { ...ended(billing), output: "Billing done" },
        ],
        tooLong,
        [...report.split("\n"), "Billing done"],
      ],
      [
        "a failed task",
        auth,
        "single",
        [{ ...costly, ...partial, status: "failed" }],
        { text: 'Agent "scout" failed: Overloaded', isError: true },
        ["Error: Overloaded", partial.output],
      ],
      [
        "a cancelled task",
        auth,
        "single",
        [{ ...costly, ...partial, status: "cancelled" }],
        { text: 'Agent "scout" cancelled: Cancelled before completion.', isError: true },
        [partial.output],
      ],
    ];

    function groupAfter(
      [, ownRequest, mode, tasks, { text, isError }]: (typeof cases)[number],
      { request = ownRequest, change = (details: any) => details, replacement = text } = {},
    ) {
      const result = { ...resultOf("same-id", text), isError };
      const details = describeCall(mode, tasks, result);
      const turn = parentTurn(request);
      turn.saveData(describeOutcomes({ replyId: turn.replyId, position: 0 }, outcomesOf(details)));
      turn.saveResult(replacement, details, isError, (own: any) =>
        change({ ...own, tasks: own.tasks.map((task: TaskView) => ({ ...task, usage: { ...task.usage, cost: 99 } })) }),
      );
      return turn.group();
    }

    const expectOnceInOrder = (rows: string[], shown: string[]) =>
      expect(rows.filter((row) => shown.includes(row))).toEqual(shown);

    it.each(cases)("of %s", (...testCase) => {
      const rows = groupAfter(testCase);

      expectOnceInOrder(rows, testCase[5]);
      expect(rows.join("\n")).toContain("$123.0000");
      expect(rows.join("\n")).not.toContain("$99");
    });

    it.each(cases)("of %s when the status of a task cannot be read either", (...testCase) => {
      const change = (own: unknown) => withUnreadable(own, "tasks.0.status");
      for (const request of [testCase[1], otherRequest]) {
        expect(groupAfter(testCase, { request, change })).toEqual(groupAfter(testCase, { request }));
      }
    });

    it("of a batch that was too long, and marks those of tasks that did not complete as partial", () => {
      const tasks = [
        { ...ended(auth), output: report },
        { ...ended(billing, "failed"), ...partial, error: "Overloaded" },
        { ...ended(auth, "cancelled"), ...partial },
        { ...ended(billing, "failed"), error: "Overloaded" },
      ];
      const rows = groupAfter(["", { tasks: [auth, billing, auth, billing] }, "parallel", tasks, tooLong, []]);

      expect(rows[0]).toBe("Subagents: 1 completed · 2 failed · 1 cancelled");
      const labeled = ["Partial reply of a task", partial.output];
      expectOnceInOrder(rows, ["END REPORT", "Error: Overloaded", ...labeled, ...labeled, "Error: Overloaded"]);
    });

    const otherRequest = scout("Review docs");

    it.each(cases.filter(([, , mode]) => mode === "parallel"))(
      "of %s, each with its own task, if it reordered them too",
      (...testCase) => {
        for (const request of [testCase[1], otherRequest]) {
          expectOnceInOrder(groupAfter(testCase, { request, change: reversed }), testCase[5]);
        }
      },
    );

    it.each(cases.filter(([, , , , result]) => result === tooLong))(
      "of %s, without an error that it added to a completed task",
      (...testCase) => {
        for (const error of ["Stale failure", null]) {
          const change = ({ tasks, ...details }: { tasks: TaskView[] }) => ({
            ...details,
            tasks: tasks.map((task) => (task.status === "completed" ? { ...task, error } : task)),
          });
          for (const request of [testCase[1], otherRequest]) {
            const rows = groupAfter(testCase, { request, change });

            expectOnceInOrder(rows, testCase[5]);
            expect(rows.join("\n")).not.toContain("Stale");
          }
        }
      },
    );

    it.each(cases)("of %s without the positions of the tasks only if there is one task", (...testCase) => {
      const [, ownRequest, mode] = testCase;
      for (const request of [ownRequest, otherRequest]) {
        const rows = groupAfter(testCase, { request, change: withoutPositions });

        if (mode === "single") expect(rows).toEqual(groupAfter(testCase, { request }));
        else expect(rows.join("\n")).not.toMatch(/REPORT|Billing done|Error|Half an answer/);
      }
    });

    const endedWithError = (request: object, output = "") => ({ ...ended(request), output, error: "Stale failure" });

    it.each<(typeof cases)[number]>([
      ["a call", auth, "single", [endedWithError(auth)], { text: "Done", isError: false }, ["Done"]],
      ["a long call", auth, "single", [endedWithError(auth, "Done")], tooLong, ["Done"]],
      [
        "a batch",
        batch,
        "parallel",
        [endedWithError(auth), endedWithError(billing)],
        { text: REPLIES, isError: false },
        ["Auth is fine", "Billing is fine"],
      ],
      [
        "a long batch",
        batch,
        "parallel",
        [endedWithError(auth, "Auth is fine"), endedWithError(billing, "Billing is fine")],
        tooLong,
        ["Auth is fine", "Billing is fine"],
      ],
    ])("of %s, without an error that was saved for a completed task", (...testCase) => {
      const [heading, ...rows] = groupAfter(testCase);

      expect(heading).toBe(`Subagents: ${testCase[5].length} completed`);
      expectOnceInOrder(rows, testCase[5]);
      expect(rows.join("\n")).not.toContain("Stale");
      expect(groupAfter(testCase, { request: otherRequest }).join("\n")).not.toContain("Stale");
    });

    it.each([
      ["reply", { output: 987654 }],
      ["error", { error: 987654 }],
    ])("except a saved %s that is not text", (_what, malformed) => {
      const tasks = [{ ...ended(auth, "failed"), ...malformed } as unknown as TaskView];
      const request = { tasks: [auth] };
      for (const asked of [request, otherRequest]) {
        const rows = groupAfter(["", request, "parallel", tasks, tooLong, []], { request: asked });

        expect(rows).toContain(tooLong.text);
        expect(rows.join("\n")).not.toContain("987654");
      }
    });

    it.each(cases.filter(([, , , , result]) => result === tooLong))(
      "of %s that were too long, but no statuses, if it changed the request before the call ran too",
      (...testCase) => {
        const [heading, ...rows] = groupAfter(testCase, { request: otherRequest });

        expect(heading).toBe("Subagents: 1 call without statuses");
        expect(rows.join("\n")).toContain("individual task statuses are unavailable");
        expectOnceInOrder(rows, testCase[5]);
        expect(rows.join("\n")).not.toMatch(/\$|scout|completed|failed/);
      },
    );

    it.each([
      [
        "a failed task",
        "after the error and marked as partial",
        partial.output,
        ["Partial reply of a task", partial.output],
      ],
      ["a failed task", "unless there is none", "", []],
      ["a cancelled task", "marked as partial", partial.output, ["Partial reply of a task", partial.output]],
    ])("of %s whose request it changed too, %s", (of, _how, output, shown) => {
      const [name, request, mode, [task], result, known] = cases.find(([name]) => name === of)!;
      const rows = groupAfter([name, request, mode, [{ ...task!, output }], result, known], { request: otherRequest });

      expect(rows).toEqual(groupWithoutStatuses(result.text, ...shown));
    });

    describe("next to a record that contradicts them", () => {
      const failure = { ...ended(billing, "failed"), error: "Overloaded" };
      const tasks = [
        { ...ended(auth), output: report },
        failure,
        { ...ended(auth, "cancelled"), ...partial },
        { ...failure, ...partial },
      ];
      const request = { tasks: [auth, billing, auth, billing] };
      const labeled = [
        ...["Reply of a task (completeness unknown)", ...report.split("\n")],
        ...["Error of a task", "Error: Overloaded"],
        ...["Reply of a task (completeness unknown)", partial.output],
        ...["Partial reply of a task", "Error: Overloaded", partial.output],
      ];
      const withAddedError = ({ tasks, ...saved }: any) => ({
        ...saved,
        tasks: tasks.map((task: TaskView) => ({ error: "Stale failure", ...task })),
      });
      const result = { ...resultOf("same-id", tooLong.text), isError: true };
      const details = describeCall("parallel", tasks, result);
      const withStatus = (status: TaskStatus) => tasks.map((task) => ({ ...task, status }));
      const own = (saved: object) => saved;
      const withoutEvidence = ({ tasks }: any) => ({
        tasks: tasks.map((task: TaskView) => ({ ...task, usage: null })),
      });

      it.each<[string, TaskView[][], (saved: any) => object]>([
        ["", [withStatus("failed")], own],
        [" and an earlier one", [tasks, withStatus("completed")], own],
        [", without the stale errors of tasks that did not fail", [withStatus("completed")], withAddedError],
        [", though they have no digests", [withStatus("completed")], (saved) => ({ ...saved, digest: {} })],
        [
          ", though they have malformed digests",
          [withStatus("completed")],
          (saved) => ({ ...saved, digest: { content: "x", tasks: 7, replies: null } }),
        ],
        [" only by the error of a task that it says completed", [withStatus("completed")], withoutEvidence],
        [" only by the error of a task that it says was cancelled", [withStatus("cancelled")], withoutEvidence],
      ])("%s, each labeled by what is known without the statuses", (_what, records, change) => {
        const turn = parentTurn(request);
        for (const recorded of records) {
          const { digest, ...outcomes } = outcomesOf(describeCall("parallel", recorded, result));
          const record = { ...outcomes, digest: { ...details.digest, tasks: digest.tasks } };
          turn.saveData(describeOutcomes({ replyId: turn.replyId, position: 0 }, record));
        }
        turn.saveResult(tooLong.text, details, true, change);

        expect(turn.group()).toEqual(groupWithoutStatuses(tooLong.text, ...labeled));
      });
    });

    const failure = { ...ended(auth, "failed"), output: "Private answer" };
    const failedText = 'Agent "scout" failed: Overloaded';
    const describeFailure = (output: string, text: string) =>
      describeCall("single", [{ ...failure, output }], { ...resultOf("same-id", text), isError: true });

    it.each([
      ["the result", "Two findings", failure.output],
      ["the partial reply", failedText, "Stale draft"],
    ])("but not once it changed %s, even if the record fits the change", (_what, text, output) => {
      const { digest } = describeFailure(output, text);
      const details = describeFailure(failure.output, failedText);
      const turn = parentTurn(auth);
      turn.saveData(describeOutcomes({ replyId: turn.replyId, position: 0 }, { ...outcomesOf(details), digest }));
      turn.saveResult(text, details, true, withReply({ output }));

      expect(turn.group()).toEqual(groupWithoutStatuses(text));
    });

    const image = { type: "image", data: "", mimeType: "image/png" };
    const oldError = `${failedText}\nTry again later`;
    const [start, end] = [oldError.slice(0, -20), oldError.slice(-20)];

    it.each<[string, object[], string[]]>([
      ["an image that kept its text", [{ ...image, text: oldError }], []],
      ["an image that kept its text, and another text,", [{ ...image, text: oldError }], ["Two findings"]],
      [
        "an image whose text cannot be read, and another text,",
        [Object.defineProperty({ ...image }, "text", unreadable)],
        ["Two findings"],
      ],
      ["texts that only together are the same", [], [start, end]],
      ["a text for each line of it", [], oldError.split("\n")],
    ])("but not once it put %s in the place of an error", (_what, images, texts) => {
      for (const request of [auth, otherRequest]) {
        const turn = parentTurn(request);
        const details = describeFailure(failure.output, oldError);
        turn.saveData(describeOutcomes({ replyId: turn.replyId, position: 0 }, outcomesOf(details)));
        turn.saveResult(oldError, details, true);
        const content = [...images, ...texts.map((text) => ({ type: "text", text }))];
        Object.assign((turn.session.getLeafEntry() as { message: object }).message, { content });

        const [heading, _separator, _status, ...shown] = turn.group();
        expect(heading).toBe("Subagents: 1 failed");
        expect(shown).toEqual(texts.flatMap((text) => text.split("\n")));
      }
    });

    it.each(cases)("of %s, but not once it changed them or the result too", (...testCase) => {
      const change = withReply({ output: "Another text", error: "Another text" });
      for (const request of [testCase[1], otherRequest]) {
        expect(groupAfter(testCase, { request, change }).join("\n")).not.toMatch(/Another text|REPORT|Half an answer/);

        const rows = groupAfter(testCase, { request, replacement: "Two findings" });
        expect(rows.filter((row) => row === "Two findings")).toHaveLength(1);
        expect(rows.join("\n")).not.toMatch(/REPORT|Overloaded|Half an answer/);
      }
    });
  });

  it.each([
    ["replies", [{ output: "Stale answer" }]],
    ["malformed replies", "Stale answer"],
  ])("do not come with %s that another extension saved with the result", (_what, replies) => {
    const turn = parentTurn(auth);
    turn.saveResult("New text");
    Object.assign((turn.session.getLeafEntry() as { message: object }).message, { replies });

    expect(turn.group()).toEqual(groupWithoutStatuses("New text"));
  });

  it("are used without the details of the result when the call left the model and thinking level open", () => {
    const turn = parentTurn({ ...auth, model: null });
    turn.saveRecord(0, "single", [{ ...ended(auth), model: "acme/fast", thinkingLevel: "high" }], resultOf("", "Done"));
    turn.saveResult();

    expect(turn.statuses()).toEqual([["completed"]]);
  });

  it("are neither guessed nor counted for the calls that lack them", () => {
    const turn = parentTurn("subagent", "subagent", "subagent");
    turn.saveOutcome(1, "completed");
    for (let call = 0; call < 3; call++) turn.saveResult();

    const [heading, ...rows] = turn.group();
    expect(heading).toBe("Subagents: 1 completed · 2 calls without statuses");
    expect(rows.filter((row) => row.includes("individual task statuses are unavailable"))).toHaveLength(2);
  });
});

describe("the groups of several saved turns", { timeout: 20_000 }, () => {
  it.each<[string, (first: string[]) => string[][]]>([
    ["is missing", () => []],
    ["was saved in parts after that of the second", (first) => first.map((id) => [id])],
  ])("keep the order of the turns when that of the first %s", async (_name, entriesFor) => {
    const session = await openSavedPi();
    const { pi } = session;
    const turns = [
      ["Review auth", "Review billing"],
      ["Review cache", "Review docs"],
    ];
    await pi.delegate(turns[0]!.map(scout), 2, turns[1]!.map(scout));
    for (const task of turns[0]!) await pi.finish(task);
    await vi.waitFor(() => expect(pi.runs).toHaveLength(4));
    for (const task of turns[1]!) await pi.finish(task);
    await pi.parentReplied();

    const resumed = await resumeEdited(session, (entries) => {
      const group = entries.find(({ customType }) => customType === GROUP_ENTRY);
      for (const [index, data] of entriesFor(group.data).entries()) {
        entries.push({ ...group, id: `late-${index}`, parentId: entries.at(-1).id, data });
      }
      group.data = null;
      return entries;
    });

    const answers = turns.map((turn) => turn.map(answerTo));
    for (const change of [resumed.settle, resumed.toggleExpansion, resumed.replaceRows]) {
      await change();
      expect((await shownGroups(resumed)).map((shown) => sequence(shown, answers.flat()))).toEqual(answers);
      expect(await shownIn(resumed, answers.flat())).toEqual(answers.flat());
    }
  });

  function savedTurns(tasks: string[], isGrouped = true) {
    const session = SessionManager.inMemory("/project");
    const saveGroup = (result: string) => session.appendCustomEntry(GROUP_ENTRY, [result]);
    const repliesIn = (group: string) => shownTurns(session, session.getEntry(group)!).map(({ replyId }) => replyId);
    const turns = tasks.map((task) => {
      const call = fauxToolCall("subagent", scout(task), { id: "same-id" });
      const reply = session.appendMessage(fauxAssistantMessage([call], { stopReason: "toolUse" }));
      const result = session.appendMessage(resultOf("same-id", answerTo(task)));
      return { reply, result, group: isGrouped ? saveGroup(result) : "" };
    });
    return { session, saveGroup, repliesIn, turns };
  }

  /** The expected numbers are the positions of the turns that each group shows, with the added groups at the end. */
  it.each<[string, number, number[][]]>([
    ["the group of the next turn shows its turn", 0, [[], [0, 1]]],
    ["its turn is grouped again when no later group shows it", 1, [[0], [], [1]]],
  ])("skip one whose data cannot be read, and %s", (_what, damaged, expected) => {
    const { session, saveGroup, repliesIn, turns } = savedTurns(["Review auth", "Review billing"]);
    Object.defineProperty(session.getEntry(turns[damaged]!.group), "data", unreadable);

    const added = ungroupedTurns(session).map(([result]) => saveGroup(result!));

    const shown = [...turns.map(({ group }) => group), ...added].map(repliesIn);
    expect(shown).toEqual(expected.map((positions) => positions.map((position) => turns[position]!.reply)));
    expect(ungroupedTurns(session)).toEqual([]);
  });

  it("include a new one for a turn whose own cannot be read, at the end of the next turn", async () => {
    const exit = interceptExit();
    const pi = await openPiRunning([scout("Review auth")]);
    await pi.finish("Review auth");
    await pi.parentReplied();
    const entries = pi.runtime.session.sessionManager.getEntries();
    const group = entries.find((entry) => entry.type === "custom" && entry.customType === GROUP_ENTRY);
    Object.defineProperty(group, "data", unreadable);
    await pi.replaceRows();
    expect(await shownGroups(pi)).toEqual([]);

    await pi.delegate([scout("Review billing")], 2);
    await pi.finish("Review billing");
    await pi.parentReplied();

    const answers = ["Review auth", "Review billing"].map(answerTo);
    for (const change of [pi.settle, pi.replaceRows]) {
      await change();
      const groups = await shownGroups(pi);
      expect(groups.map((shown) => sequence(shown, answers))).toEqual(answers.map((answer) => [answer]));
      expect(await shownIn(pi, answers)).toEqual(answers);
    }
    expect(exit).not.toHaveBeenCalled();
  });

  it("are found without delay in a session of hundreds of turns", () => {
    const { session, repliesIn, turns } = savedTurns(Array.from({ length: 400 }, (_, index) => `Review ${index}`));

    const start = performance.now();
    const shown = turns.map(({ group }) => repliesIn(group));
    const ungrouped = ungroupedTurns(session);
    const elapsed = performance.now() - start;

    expect(shown).toEqual(turns.map(({ reply }) => [reply]));
    expect(ungrouped).toEqual([]);
    expect(elapsed).toBeLessThan(1000);
  });

  function summarizedSession(isGrouped: boolean) {
    const { session, saveGroup, repliesIn, turns } = savedTurns(["Review auth", "Review billing"], isGrouped);
    const [summarized, kept] = turns;
    const branch = session.getBranch();
    const firstKept = branch[findCutPoint(branch, 0, branch.length, 1).firstKeptEntryIndex]!.id;
    session.appendCompaction("Summary", firstKept, 1000);
    return { session, saveGroup, summarized: summarized!, kept: kept!, firstKept, repliesIn };
  }

  it("leave out a turn that Pi has summarized", () => {
    const { session, saveGroup, kept, firstKept, repliesIn } = summarizedSession(false);
    expect(firstKept).toBe(kept.reply);

    expect(ungroupedTurns(session)).toEqual([[kept.result]]);
    expect(repliesIn(saveGroup(kept.result))).toEqual([kept.reply]);
    expect(ungroupedTurns(session)).toEqual([]);
  });

  it("leave out a turn that Pi has summarized although it kept the group of that turn", () => {
    const { session, summarized, kept, firstKept, repliesIn } = summarizedSession(true);
    expect(firstKept).toBe(summarized.group);

    expect(repliesIn(summarized.group)).toEqual([]);
    expect(repliesIn(kept.group)).toEqual([kept.reply]);
    expect(ungroupedTurns(session)).toEqual([]);
  });
});

it.each([
  ["a new ID", "call-1", "call-2"],
  ["the ID of a finished call", "call-1", "call-1"],
])("shows in the row of a call with %s that never ran why it did not", async (_name, finished, id) => {
  const home = await scoutHome();
  const sessionManager = SessionManager.inMemory(home.cwd);
  sessionManager.appendMessage({ role: "user", content: "Delegate the work.", timestamp: NOW });
  sessionManager.appendMessage(
    fauxAssistantMessage([fauxToolCall("subagent", scout("Review billing"), { id: finished })], {
      stopReason: "toolUse",
    }),
  );
  sessionManager.appendMessage(resultOf(finished, answerTo("Review billing")));
  sessionManager.appendMessage(
    fauxAssistantMessage([fauxToolCall("subagent", scout("Review auth"), { id })], {
      stopReason: "error",
      errorMessage: "Provider overloaded",
    }),
  );

  const pi = await openPi(home, { sessionManager });

  const parts = ["scout — Review auth", "Provider overloaded", answerTo("Review billing")];
  expect(sequence(pi.history(), parts)).toEqual(parts);
});

describe("tool activity of one task", () => {
  const start = (id: string, name = id) => ({ type: "tool_start", id, name, args: {} }) as const;
  const end = (id: string, name = id) => ({ type: "tool_end", id, name, isError: false }) as const;

  it("lists a running tool that has the ID of a finished one, next to more running tools than the limit", () => {
    const state = createExecutionState();
    const others = Array.from({ length: 50 }, (_, index) => `other-${index}`);
    state.apply([start("call-0", "read"), end("call-0", "read"), { type: "turn_start" }, start("call-0", "grep")]);
    state.apply(others.map((id) => start(id)));
    const running = () => state.tools().flatMap(({ name, state }) => (state === "running" ? [name] : []));
    expect(running()).toEqual(["grep", ...others]);

    state.apply(others.map((id) => end(id)));

    expect(running()).toEqual(["grep"]);
  });

  it("lets a retry finish with a tool that has the ID and name of one the earlier attempt never finished", () => {
    const state = createExecutionState();
    const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: 0 };
    const progress = () => renderProgress([taskView({ tools: state.tools() })], { now: NOW })[0];
    state.apply([start("call-0", "read"), { type: "agent_end", willRetry: true }, { type: "agent_start" }]);
    expect(progress()).toContain("scout running —");
    state.apply([start("call-0", "read")]);
    expect(progress()).toContain("scout running (read) —");
    state.apply([end("call-0", "read")]);
    expect(progress()).toContain("scout running —");
    state.apply([
      { type: "assistant_message", text: "Done", stopReason: "stop", usage },
      { type: "agent_end", willRetry: false },
      { type: "agent_settled", aborted: false },
    ]);

    expect(state.result()).toEqual({ output: "Done" });
  });

  it("drops the oldest finished tool beyond the limit, and keeps one that is still running", () => {
    const state = createExecutionState();
    state.apply([start("slow")]);
    for (let index = 1; index <= 60; index++) state.apply([start(`tool-${index}`), end(`tool-${index}`)]);

    const tools = state.tools();
    expect(tools).toHaveLength(50);
    expect(tools[0]).toEqual({ name: "slow", state: "running" });
    expect(tools[1]?.name).toBe("tool-12");
    expect(tools.at(-1)?.name).toBe("tool-60");
  });
});
