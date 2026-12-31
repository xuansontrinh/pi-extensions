import { describe, expect, it } from "vitest";
import { formatCommandResult } from "../src/command-output.js";
import {
  crewMetrics,
  describeCall,
  dispatchLine,
  renderCommandResult,
  renderCompletion,
  renderGroup,
  renderProgress,
  renderResult,
  type TaskStatus,
} from "../src/renderer.js";
import { COMPLETION_MESSAGE } from "../src/transcript.js";
import { inspectTasks } from "./support/activity.js";
import { KEYS, NOW, plain, taskView } from "./support/inspection.js";
import { boardRows, namingTheme, styleOf, terminalLayouts } from "./support/layout.js";

const progress = (...views: ReturnType<typeof taskView>[]) => plain(renderProgress(views, { now: NOW }));

describe("renderProgress", () => {
  it.each<TaskStatus>(["queued", "running", "completed", "failed", "cancelled"])(
    "labels a %s task with its state on the line naming its agent",
    (status) => {
      const lines = progress(taskView({ agent: "alpha", status })).split("\n");

      expect(lines.some((line) => line.includes("alpha") && line.includes(status))).toBe(true);
    },
  );

  it("lists concurrent tasks in input order, each with its own state", () => {
    const statuses: TaskStatus[] = ["completed", "running", "queued", "failed", "cancelled"];
    const agents = ["alpha", "bravo", "charlie", "delta", "echo"];

    const lines = progress(
      ...statuses.map((status, index) => taskView({ id: `t${index}`, agent: agents[index]!, status })),
    ).split("\n");

    const positions = agents.map((agent) => lines.findIndex((line) => line.includes(agent)));
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
    agents.forEach((agent, index) => {
      expect(lines.find((line) => line.includes(agent))).toContain(statuses[index]);
    });
  });

  it("shows the live tool activity of each running task", () => {
    const text = progress(
      taskView({ id: "a", agent: "alpha", tools: [{ name: "grep", state: "running" }] }),
      taskView({ id: "b", agent: "bravo", tools: [{ name: "find", state: "running" }] }),
    );

    expect(text).toContain("grep");
    expect(text).toContain("find");
  });

  it("tells two runs of the same agent apart by their title, without their instructions", () => {
    const text = progress(
      taskView({ id: "a", title: "Token expiry", task: "Review the auth module" }),
      taskView({ id: "b", title: "Invoice rounding", task: "Review the billing module" }),
    );

    expect(text).toMatch(/Token expiry.*\n.*Invoice rounding/);
    expect(text).not.toContain("Review the");
  });

  it("measures the elapsed time of a running task up to now", () => {
    const view = (seconds: number) => taskView({ startedAt: NOW - seconds * 1000 });

    expect(progress(view(12))).toMatch(/\b12(\.\d)?s/);
    expect(progress(view(65))).toMatch(/1m ?5s|1:05/);
  });

  it("does not change the tasks it renders", () => {
    const view = taskView({ output: "partial", tools: [{ name: "grep", state: "running" }], startedAt: NOW - 1000 });
    const before = structuredClone(view);

    progress(view);

    expect(view).toEqual(before);
  });
});

it.each([
  [{ background: true }, "Started in background"],
  [{ background: false }, "Moved to background"],
  [{}, "Background"],
] as const)("labels the command acknowledgement for %j", (options, action) => {
  const details = { background: true, tasks: [{ number: 7, status: "running" }] };
  const content = [{ type: "text" as const, text: JSON.stringify(details) }];
  const result = renderCommandResult(
    { details, content },
    { numbers: [7], command: "npm test", ...options },
    false,
    namingTheme,
  );
  expect(plain(result.render(60)).trim()).toBe(`↳ ${action} · #7`);
});

describe.each(terminalLayouts)("commands in $width columns in $palette", ({ width, theme }) => {
  it("marks line breaks without collapsing quoted spaces in compact previews", () => {
    const command = "echo '  '\r\nid";
    const view = taskView({ id: "1", kind: "shell", task: command });
    const result = renderCommandResult(
      { details: { task: 1, status: "completed" }, content: [{ type: "text", text: "Command #1 completed." }] },
      { command, numbers: [1] },
      false,
      theme,
    );
    const previews = [
      plain([dispatchLine("Started command", command, "Run command", theme, width)]),
      boardRows([view], { width, theme }).join("\n"),
      inspectTasks([view], { width, theme }).press("l"),
      plain(result.render(width)),
    ];
    for (const preview of previews) expect(preview).toContain("echo '  ' ↵ id");
  });

  it("scrolls from output to the full safe command, including blank lines and spaces across wraps", () => {
    const first = "x".repeat(width - 3);
    const task = `echo '  '\n\n  \x1b[2Jecho next\n${first}   📋\n${"pwd\n".repeat(24)}echo last`;
    const view = taskView({ kind: "shell", task, output: "last output" });
    const { screen, press } = inspectTasks([view], { width, height: 16, theme });
    expect(screen()).toMatch(/echo last[\s\S]*OUTPUT[\s\S]*last output/);
    const top = press(...Array<string>(6).fill(KEYS.pageUp));
    expect(top).toContain(`$ echo '  '\n  \n    echo next\n  ${first} \n    📋`);
    expect(press(...Array<string>(6).fill(KEYS.pageDown))).toContain("last output");
  });
});

describe.each(["foreground", "background"])("%s command failure", (mode) => {
  const command = "npm test";
  const details = { task: 1, status: "failed" } as const;
  const render = (text: string, expanded: boolean, width: number) => {
    const content = [{ type: "text" as const, text }];
    const component =
      mode === "foreground"
        ? renderCommandResult({ content, details }, { command, numbers: [1] }, expanded, namingTheme)
        : renderCompletion(
            { role: "custom", customType: COMPLETION_MESSAGE, display: true, timestamp: NOW, content },
            { expanded, outputPad: 0, keyText: () => "", keyHint: () => "" },
            namingTheme,
            {
              contentDigest: "",
              statuses: [{ kind: "shell", number: details.task, status: details.status }],
              rows: [{ name: command, block: 0 }],
              crew: [],
            },
          );
    return plain(component.render(width));
  };

  it("keeps the warning and final output in a compact preview", () => {
    const text = formatCommandResult(
      details.task,
      { status: details.status, exitCode: 1, error: "Command exited with code 1." },
      { truncated: true, gap: true, missing: true, moreAvailable: true },
      { text: "Starting checks\nRunning checks\nCart failed.", truncated: true },
    );
    const compact = render(text, false, 110);
    expect(compact).not.toMatch(/[↑↓$]/);
    expect(compact).toContain("earlier output is unavailable");
    expect(compact).not.toContain("Running checks");
    expect(compact.match(/Cart failed\./g)).toHaveLength(1);
    expect(render(text, true, 110)).toMatch(/Starting checks\s+Running checks\s+Cart failed\./);
  });

  it("fits a short preview on one line without repeating the exit code", () => {
    const result = (error: string) =>
      formatCommandResult(
        details.task,
        { status: details.status, durationMs: 480, exitCode: 7, error },
        { truncated: false, gap: false, missing: false, moreAvailable: false },
        { text: "Checking checkout\nCheckout check failed.\n", truncated: false },
      );
    const error = "Command exited with code 7.";
    const compact = render(result(error), false, 60);
    expect(compact).toContain("Checking checkout Checkout check failed.");
    expect(compact).toContain("480 ms, exit code 7");
    expect(compact).not.toContain(error);
    expect(render(result(error), true, 60)).toMatch(
      /Command exited with code 7\.\s+Checking checkout *\nCheckout check failed\./,
    );
    const diagnostic = "Could not confirm termination.";
    expect(render(result(diagnostic), false, 60)).toContain(diagnostic);
  });
});

describe.each(terminalLayouts)("result groups at $width columns in $palette", ({ width, theme }) => {
  const tasks = [
    {
      ...taskView({
        status: "completed",
        title: "Review checkout",
        output: "Ready.",
        startedAt: NOW - 8000,
        endedAt: NOW,
        usage: { input: 6200, output: 380, cost: 0.0246, cacheRead: 0, cacheWrite: 0, turns: 1 },
      }),
      number: 1,
    },
    { ...taskView({ status: "failed", startedAt: NOW, error: "Not ready." }), number: 2 },
  ];
  const content = tasks.map(({ output, error }) => ({ type: "text" as const, text: error ?? output }));
  const foreground = (expanded: boolean) =>
    renderGroup(
      tasks.map((task, index) => {
        const result = { content: [content[index]!], isError: !!task.error };
        return { ...result, details: describeCall("single", [task], result) };
      }),
      { expanded, theme, width, shortcut: "ctrl+d" },
    );
  const background = (expanded: boolean) =>
    renderCompletion(
      { role: "custom", customType: COMPLETION_MESSAGE, display: true, timestamp: NOW, content },
      { expanded, outputPad: 1, keyText: (key) => (key === "app.tools.expand" ? "ctrl+d" : ""), keyHint: () => "" },
      theme,
      {
        contentDigest: "",
        statuses: tasks.map(({ number, status }) => ({ kind: "agent", number, status })),
        rows: tasks.map((task, block) => ({
          name: task.agent,
          ...(task.title && { title: task.title }),
          metrics: crewMetrics(task),
          block,
        })),
        crew: [],
      },
    ).render(width);

  it("aligns measured crew details to the right or below the reply and omits unavailable metrics", () => {
    const metrics = "8s · ↑6.2k ↓380 · $0.0246";
    for (const [rows, pad] of [
      [foreground(false), 0],
      [background(false), 1],
    ] as const) {
      const lines = plain(rows)
        .split("\n")
        .map((line) => line.trimEnd());
      const title = lines.findIndex((line) => line.includes("Review checkout"));
      expect(title).toBeGreaterThan(0);
      expect(lines[title + 1]?.trim()).toBe("Ready.");
      if (width === 60) expect(lines[title + 2]).toBe(" ".repeat(3 + pad) + metrics);
      else {
        expect(lines[title]).toHaveLength(width - pad);
        expect(lines[title]?.endsWith(metrics)).toBe(true);
      }
      expect(lines.join("\n").split(metrics)).toHaveLength(2);
      expect(lines.slice(lines.findIndex((line) => line.includes("#2"))).join("\n")).not.toMatch(/\d+s|[↑↓$]/);
    }
  });

  it.each([false, true])("fits Pi's configured shortcut beside the counts or below them (expanded: %s)", (expanded) => {
    const hint = `Ctrl+D ${expanded ? "Collapse" : "Expand"}`;
    for (const [label, rows, pad] of [
      ["Results", foreground(expanded), 0],
      ["Background results", background(expanded), 1],
    ] as const) {
      const heading = `TASKCREW  ${label} · 1 completed · 1 failed`;
      const lines = plain(rows)
        .split("\n")
        .map((line) => line.trim());
      if (width === 60 && pad) expect(lines.slice(0, 2)).toEqual([heading, hint]);
      else expect(lines[0]).toBe(heading + hint.padStart(width - 2 * pad - heading.length));
      if (theme === namingTheme) {
        expect(styleOf("TASKCREW", rows[0]!)).toMatchObject({ color: "accent", bold: true });
        expect(styleOf(label, rows[0]!)?.bold).toBe(true);
        expect(styleOf("1 completed", rows[0]!)?.color).toBe("success");
        expect(styleOf("1 failed", rows[0]!)?.color).toBe("error");
      }
    }
  });
});

describe("renderResult", () => {
  const finished = taskView({
    status: "completed",
    model: "acme/fast",
    thinkingLevel: "high",
    startedAt: 1_000,
    endedAt: 84_000,
    usage: { input: 1234, output: 567, cacheRead: 0, cacheWrite: 0, cost: 0.0421, turns: 2 },
    output: 'First line\n  {"verdict":"clean"}\n',
  });
  const result = (view = finished, expanded = true) => plain(renderResult([view], { expanded }));

  it("shows the elapsed time, model, thinking level, token usage and cost", () => {
    const text = result();

    expect(text).toMatch(/1m ?23s|1:23|83s/);
    expect(text).toContain("acme/fast");
    expect(text).toContain("high");
    expect(text).toMatch(/1\.2k|1,234|1234/);
    expect(text).toContain("567");
    expect(text).toMatch(/\$0\.04/);
  });

  it("keeps metrics aligned when only the model details need another line", () => {
    const model = "provider/" + "long-model-".repeat(6);
    const rows = renderResult([{ ...finished, model }], { width: 110 });
    expect(rows[0]).toHaveLength(110);
    expect(rows[0]).toMatch(/1m 23s · ↑1\.2k ↓567 · \$0\.0421$/);
    expect(rows.at(-1)).toContain(model);
  });

  it("leaves out what is not available instead of printing placeholders", () => {
    const text = result(taskView({ status: "failed", error: "model exploded" }));

    expect(text).toContain("model exploded");
    expect(text).not.toMatch(/undefined|NaN|null|Infinity/);
  });

  it("shows the reply as it is, without altering the task", () => {
    const before = structuredClone(finished);

    const text = result();

    expect(text).toContain("First line");
    expect(text).toContain('{"verdict":"clean"}');
    expect(finished).toEqual(before);
  });

  it("shows every task of a batch", () => {
    const text = plain(
      renderResult([
        taskView({ id: "a", agent: "alpha", status: "completed", model: "acme/fast" }),
        taskView({ id: "b", agent: "bravo", status: "failed", model: "acme/slow", error: "boom" }),
      ]),
    );

    expect(text).toMatch(/alpha[\s\S]*acme\/fast[\s\S]*bravo[\s\S]*acme\/slow/);
    expect(text).toContain("boom");
  });
});
