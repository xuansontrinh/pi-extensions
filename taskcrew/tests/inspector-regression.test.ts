import { CURSOR_MARKER } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import { createInspector } from "../src/inspector.js";
import { renderCall, renderProgress, renderResult } from "../src/renderer.js";
import { createTaskBoard } from "../src/tool.js";
import { KEYS, NOW, plain, SECRET_THOUGHT, taskView } from "./support/inspection.js";
import { suiteTimeout } from "./support/ownership.js";
import { agentEnd, assistantEnd, jsonl, settled } from "./support/pi-events.js";
import { runToEnd } from "./support/run-agent.js";

const RETAINED_CHARS = 100_000;

const lines = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, index) => `line-${String(from + index).padStart(5, "0")}\n`).join("");

function reading(output: string, height: number | (() => number) = 14) {
  const inspector = createInspector({ now: () => NOW, height, onClose: () => undefined });
  const write = (text: string, id = "task-1", error?: string) =>
    inspector.update(taskView({ id, output: text, ...(error && { error }) }));
  write(output);
  return {
    inspector,
    write,
    screen: (width: number) => plain(inspector.render(width)).split("\n"),
    shown: (width = 80): string[] => plain(inspector.render(width)).match(/^(line-|word|Error).*$/gm) ?? [],
    press: (key: string, times = 1) => {
      for (let count = 0; count < times; count++) inspector.handleInput(key);
    },
  };
}

type Reading = ReturnType<typeof reading>;

/** Everything that can be read by scrolling up, without the line breaks of the terminal's width. */
function readable({ screen, press }: Reading, width: number) {
  const frames = Array.from({ length: 40 }, () => {
    const rows = screen(width);
    press(KEYS.pageUp);
    return rows.join(" ");
  });
  return frames.join(" ").replace(/\s+/g, " ");
}

function scrollUpTo(text: string, { shown, press }: Reading, width?: number) {
  for (let page = 0; page < 100 && !shown(width).includes(text); page++) press(KEYS.pageUp);
  expect(shown(width)).toContain(text);
}

describe("reading position while output arrives", () => {
  it("keeps the same text on screen after scrolling up", () => {
    const { write, shown, press } = reading(lines(1, 100));
    press(KEYS.pageUp, 2);
    const before = shown();
    expect(before).not.toContain("line-00100");

    for (let last = 101; last <= 150; last++) {
      write(lines(1, last));
      expect(shown()).toEqual(before);
    }
  });

  it("follows new output at the bottom", () => {
    const { write, shown } = reading(lines(1, 100));

    write(lines(1, 150));

    expect(shown()).toContain("line-00150");
  });

  it("follows new output again after returning to the bottom", () => {
    const { write, shown, press } = reading(lines(1, 100));
    press(KEYS.pageUp, 2);
    write(lines(1, 120));
    press(KEYS.pageDown, 60);

    write(lines(1, 150));

    expect(shown()).toContain("line-00150");
  });

  it("keeps a separate position for each task, including while another one is shown", () => {
    const { write, shown, press } = reading(lines(1, 100));
    write(lines(501, 600), "task-2");
    press(KEYS.pageUp, 2);
    const first = shown();
    press(KEYS.left);
    press(KEYS.pageUp, 3);
    const second = shown();

    write(lines(1, 150));
    write(lines(501, 650), "task-2");

    expect(shown()).toEqual(second);
    press(KEYS.right);
    expect(shown()).toEqual(first);
  });

  it("keeps the same text on screen while older output is dropped from the front", () => {
    const { write, shown, press } = reading(lines(1, 9_000));
    press(KEYS.pageUp, 2);
    const before = shown();

    for (const last of [9_500, 10_000, 12_000]) {
      write(lines(1, last).slice(-50_000));
      expect(shown()).toEqual(before);
    }
  });

  it.each([
    ["", "\n"],
    ["\x1b[31m", "\x1b[0m\n"],
  ])("keeps the same text on screen while equal lines wrapped in %j are dropped from the front", (before, after) => {
    const equal = `${before}line-same${after}`.repeat(4_950);
    const window = (last: number) => `${equal}${lines(1, last)}`.slice(-50_000);
    const view = reading(window(50));
    const { write, shown } = view;
    scrollUpTo("line-same", view);
    const visible = shown();
    expect(visible).toContain("line-00001");

    for (let last = 51; last <= 80; last++) {
      write(window(last));
      expect(shown()).toEqual(visible);
    }
  });

  it.each<[string, (word: string, index: number) => string, number, number, number]>([
    ["links", (word, index) => `\x1b]8;;https://example.com/${index}\x1b\\${word}\x1b]8;;\x1b\\ `, 14, 2, 60_100],
    ["coloured words separated by tabs", (word) => `\x1b[31m${word}\x1b[0m\t\t`, 18, 3, 60_400],
  ])("keeps the same text on screen while a line of %s is cut from the front", (_name, format, height, pages, last) => {
    const line = Array.from({ length: 6_000 }, (_, index) => format(`word${10_000 + index}`, index)).join("");
    const window = (end: number) => line.slice(end - 50_000, end);
    const { write, shown, press } = reading(window(60_000), height);
    shown();
    press(KEYS.pageUp, pages);
    const top = shown()[0]?.match(/word\d{5}/)?.[0];
    expect(top).toBeDefined();

    for (let end = 60_001; end <= last; end++) {
      write(window(end));
      expect(shown()[0]).toContain(top);
    }
  });

  it("keeps the reading position when only text below it is rewritten", () => {
    const { write, shown, press } = reading(`${lines(1, 100)}draft`);
    press(KEYS.pageUp, 2);
    const before = shown();

    write(`${lines(1, 100)}final`);

    expect(shown()).toEqual(before);
  });

  it("shows the oldest retained output once the text on screen has been dropped", () => {
    const { write, shown, press } = reading(lines(1, 9_000));
    press(KEYS.pageUp, 2);
    const grown = lines(1, 30_000);

    write(grown);

    const oldest = grown.slice(-RETAINED_CHARS).split("\n")[1];
    expect(shown()).toContain(oldest);
  });

  it("keeps the reading position when the task fails and its error appears above the output", () => {
    const { write, shown, press } = reading(lines(1, 100));
    press(KEYS.pageUp, 2);
    const before = shown();

    write(lines(1, 100), "task-1", "model exploded");

    expect(shown()).toEqual(before);
  });

  it("keeps the reading position when an escape sequence arrives in two parts", () => {
    const { write, shown, press } = reading(`${lines(1, 100)}\x1b[3`);
    press(KEYS.pageUp, 2);
    const before = shown();

    write(`${lines(1, 100)}\x1b[31mred`);

    expect(shown()).toEqual(before);
  });

  it("keeps the top row inside a long wrapped line through growth and a change of width", () => {
    const words = (count: number) => Array.from({ length: count }, (_, index) => `word${index}`).join("  ");
    const { write, shown, press } = reading(words(400));
    shown(40);
    press(KEYS.pageUp, 2);
    const before = shown(40);
    const topWord = before[0]?.split(" ")[0];

    write(words(500));

    expect(shown(40)).toEqual(before);
    expect(shown(60)[0]?.split(/ +/)).toContain(topWord);
    expect(shown(40)).toEqual(before);
  });
});

describe("tasks dropped from the session history", () => {
  const follow = (count: number) => {
    const board = createTaskBoard();
    const { inspector, screen, press } = reading("");
    inspector.remove("task-1");
    board.subscribe((view, removed) => {
      inspector.update(view);
      removed.forEach(inspector.remove);
    });
    for (let index = 1; index <= count; index++) {
      board.set(taskView({ id: `run-${index}`, status: "completed", output: `notes ${index}\n${lines(1, 50)}` }));
    }
    return { board, screen, press };
  };

  it("leave the open view, which moves on to the oldest one that is kept, whose number stays the same", () => {
    const { screen, press } = follow(130);

    press(KEYS.pageUp, 100);

    expect(screen(80).join("\n")).toMatch(/scout(?: #run-31)? +✓ Completed[^]*\bTask 100 of 100 · #run-31\b/);
    expect(screen(80)).toContain("notes 31");
  });

  it("take their reading position with them", () => {
    const { board, screen, press } = follow(100);
    press(KEYS.pageUp, 100);
    expect(screen(80)).toContain("notes 1");

    board.set(taskView({ id: "run-101", status: "completed" }));
    board.set(taskView({ id: "run-1", status: "completed", output: lines(1, 50) }));
    press(KEYS.left, 100);

    expect(screen(80)).toContain("line-00050");
  });

  it("leave an empty view when none is left", () => {
    const { inspector, screen } = reading("notes");

    inspector.remove("task-1");

    expect(screen(80)[0]).toBe("No subagent tasks yet.");
  });
});

describe("full layout in a narrow terminal", () => {
  const usage = { input: 1234, output: 567, cacheRead: 0, cacheWrite: 0, cost: 0.0421, turns: 1 };

  it("shows the latest tools with their states, and the usage next to a long model identifier", () => {
    const { inspector, screen } = reading("", 18);
    const reads = Array.from({ length: 7 }, () => ({ name: "read", state: "done" as const }));

    inspector.update(
      taskView({
        startedAt: NOW - 12_000,
        model: `provider/${"long-model-name-".repeat(5)}`,
        thinkingLevel: "high",
        usage,
        tools: [...reads, { name: "edit", state: "failed" }, { name: "grep", state: "running" }],
      }),
    );

    const shown = screen(64).join("\n");
    for (const text of ["12s", "↑1.2k ↓567", "$0.0421", "thinking high"]) expect(shown).toContain(text);
    for (const tool of ["✓ read", "✗ edit", "▶ grep"]) expect(shown).toContain(tool);
  });

  it.each([
    [64, 11],
    [64, 18],
    [80, 18],
  ])("scrolls up to the rest of a long model identifier at %ix%i, and stays there", (width, height) => {
    const { inspector, screen, press } = reading("", height);
    const model = `provider/${"long-model-name-".repeat(60)}end`;
    const write = (output: string, error?: string) =>
      inspector.update(
        taskView({ model, usage, output, tools: [{ name: "grep", state: "running" }], ...(error && { error }) }),
      );
    write(lines(1, 30));
    const seen: string[] = [];
    for (let count = 0; count < 60; count++) {
      seen.push(...screen(width));
      press(KEYS.pageUp);
    }
    expect(seen.some((row) => row.endsWith("end"))).toBe(true);
    const top = screen(width);

    write(lines(1, 9_000).slice(-50_000), "boom");

    expect(screen(width)).toEqual(top);
  });

  it("scrolls up to the end of the long instructions that P shows, which tell apart two runs of an agent", () => {
    const view = reading("");
    const start = "Review the error handling of every exported function and list the missing checks in the module";
    for (const [id, name] of Object.entries({ "task-1": "AUTH", "task-2": "BILLING" })) {
      view.inspector.update(taskView({ id, task: `${start}\nnamed ${name}`, output: lines(1, 30) }));
    }

    view.press("p");
    const first = readable(view, 80);
    for (const key of ["p", KEYS.left, "p"]) view.press(key);
    const second = readable(view, 80);

    expect(first).toContain("module named AUTH");
    expect(first).not.toContain("BILLING");
    expect(second).toContain("module named BILLING");
    expect(second).not.toContain("AUTH");
  });

  it("shows every running tool after H, however many run at once, as the arrows go through them", () => {
    const { inspector, screen, press } = reading("", 18);
    const tools = Array.from({ length: 51 }, (_, index) => ({ name: `read-${index}`, state: "running" as const }));
    inspector.update(taskView({ tools, output: lines(1, 30) }));
    const listed = (frame: string[]) =>
      tools.filter(({ name }) => frame.some((row) => new RegExp(`▶ ${name}\\b`).test(row)));
    expect(listed(screen(100))).toEqual(tools.slice(-4));

    press("h");
    const frames = [KEYS.down, KEYS.up].flatMap((key) =>
      tools.map(() => {
        press(key);
        return screen(100);
      }),
    );

    expect(listed(frames.flat())).toEqual(tools);
  });

  it("keeps the status in the title next to a long agent name, and scrolls up to the whole name", () => {
    const view = reading("", 18);
    const agent = `${"reviewer-".repeat(7)}end`;
    view.inspector.update(taskView({ agent, status: "failed", output: lines(1, 30) }));

    const title = view.screen(64).find((row) => row.startsWith("reviewer-")) ?? "";

    expect(title).toMatch(/^reviewer-\S*(?:…|\.{3})(?: #task-1)? +✗ Failed$/);
    expect(title).toHaveLength(64);
    expect(readable(view, 64).replaceAll(" ", "")).toContain(agent);
  });

  it("keeps some output in sight however long the model identifier is", () => {
    const { inspector, shown } = reading("", 12);

    inspector.update(taskView({ model: "long-model-name-".repeat(100), output: lines(1, 50) }));

    expect(shown(64)).toContain("line-00050");
  });
});

describe("text written by the child", () => {
  const CLEAR = "\x1b[2J\x1b[3J\x9b2J\x07";

  it("cannot send control sequences to the terminal through any field of the view, and stays as it was", () => {
    const view = taskView({
      agent: `scout${CLEAR}`,
      task: `Review${CLEAR} the diff`,
      status: "failed",
      model: `acme${CLEAR}`,
      tools: [{ name: `grep${CLEAR}`, state: "running" }],
      error: `boom${CLEAR}\nsecond${CLEAR}`,
      output: `\tnotes${CLEAR}\nmore${CLEAR}`,
    });
    const before = structuredClone(view);
    const { inspector, press } = reading("");
    inspector.update(view);
    const inspected = () => inspector.render(100).map((line) => line.replace(CURSOR_MARKER, ""));

    const frames = [renderProgress([view], { now: NOW }), renderResult([view], { expanded: true }), inspected()];
    press("p");
    const instructed = [renderCall({ agent: view.agent, task: view.task }, { expanded: true }), inspected()];

    for (const frame of instructed) expect(frame.join("\n")).toContain("Review");
    for (const frame of [...frames, ...instructed]) {
      expect(frame.join("\n")).toContain("scout");
      for (const line of frame) expect(line).not.toMatch(/[\x00-\x1f\x7f-\x9f]/);
    }
    expect(frames[1]).toEqual(expect.arrayContaining([expect.stringMatching(/^ {3}notes/)]));
    expect(view).toEqual(before);
  });

  it("keeps the private reasoning of a malformed message out of the error that is shown", suiteTimeout, async () => {
    const malformed = assistantEnd("", {
      content: [{ type: "thinking", thinking: SECRET_THOUGHT }],
      usage: { input: -1 },
    });

    const result = await runToEnd([{ stdout: jsonl(malformed, assistantEnd("Final"), agentEnd(), settled()) }]);

    expect(result).toMatchObject({ status: "failed", error: expect.stringMatching(/malformed/) });
    expect(JSON.stringify(result)).not.toContain(SECRET_THOUGHT);
  });
});

describe("compact layout", () => {
  it.each([
    ["fullscreen", 6],
    ["regular", 10],
  ])("leaves at least half of a 40x10 %s terminal to the output, and pages through it", (_mode, height) => {
    const { screen, shown, press } = reading(lines(1, 100).trimEnd(), height);

    const rows = screen(40);
    expect(rows).toHaveLength(height);
    expect(rows.slice(0, 2).join(" ")).toMatch(/scout.*▶.*#task-1\b/);
    expect(rows.at(-1)).toMatch(/Esc Back$/);
    const end = shown(40);
    expect(end.length).toBeGreaterThanOrEqual(height / 2);
    expect(end).toContain("line-00100");

    press(KEYS.pageUp);
    expect(shown(40)).not.toContain("line-00100");
    press(KEYS.pageDown);
    expect(shown(40)).toEqual(end);
  });

  it("gives way to the full layout as the terminal grows, keeping the reading position", () => {
    let height = 6;
    const view = reading(lines(1, 100), () => height);
    const { screen, shown } = view;
    scrollUpTo("line-00050", view, 40);
    const top = shown(40)[0];
    expect(screen(40).join(" ")).not.toContain("Switch task");

    height = 26;

    const rows = screen(100);
    expect(rows.join("\n")).toMatch(/^scout(?: #task-1)? +▶ Running\n.*\bTask 1 of 1 · #task-1$/m);
    expect(rows.join(" ")).toContain("Switch task");
    expect(shown(100)[0]).toBe(top);
  });

  it("keeps the status and the number in sight next to a long agent name", () => {
    const { inspector, screen } = reading("", 6);

    inspector.update(taskView({ agent: "reviewer-".repeat(7), status: "cancelled" }));

    expect(screen(40).slice(0, 2).join(" ")).toMatch(/rev\S*(?:…|\.{3}).*⊘.*#task-1\b/);
  });

  it.each(["Review auth", "Review asia"])("gives access to the whole task %s and its running tool", (task) => {
    const view = reading("", 6);
    const { inspector, screen, press } = view;
    const tools = [{ name: "grep", state: "running" as const }];
    inspector.remove("task-1");
    ["Review docs", task, "Review code"].forEach((name, index) =>
      inspector.update(taskView({ id: `${index + 1}`, task: name, tools, output: lines(1, 20) })),
    );
    press(KEYS.left);
    expect(screen(40).slice(0, 2).join(" ")).toMatch(/scout.*▶.*#2\b/);

    expect(readable(view, 40)).toContain("▶ grep");

    press("p");
    expect(readable(view, 40)).toContain(task);
  });

  it("shows what its header line cuts above the output", () => {
    const { inspector, screen, press } = reading("", 8);
    const agent = "authentication-and-authorization-reviewer";

    inspector.update(taskView({ agent, task: "Review billing", model: "acme/fast", output: lines(1, 20) }));
    const top = () => {
      screen(40);
      press(KEYS.pageUp, 20);
      return screen(40).slice(1).join("").replace(/\s+/g, "");
    };

    expect(top()).toMatch(new RegExp(`Agent:${agent}.*acme/fast`));
    press("p");
    expect(top()).toContain("Reviewbilling");
  });

  it("does not change as metadata and tools appear", () => {
    const { inspector, screen } = reading(lines(1, 100), 10);
    const before = screen(100).at(-1);

    inspector.update(taskView({ startedAt: NOW, tools: [{ name: "read", state: "running" }] }));

    expect(screen(100).at(-1)).toBe(before);
  });
});
