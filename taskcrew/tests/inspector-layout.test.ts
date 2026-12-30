import { homedir } from "node:os";
import { join, sep } from "node:path";
import { initTheme, ToolExecutionComponent } from "@earendil-works/pi-coding-agent";
import {
  Container,
  ScrollView,
  Text,
  TuiAltScreen,
  TuiMainScreen,
  visibleWidth,
  VStack,
  type Component,
  type OverlayHandle,
  type OverlayOptions,
  type Terminal,
  type TUI,
} from "@earendil-works/pi-tui";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { describeCall, type TaskView } from "../src/renderer.js";
import { ENTER, inspectTasks, TO_FIRST_TASK } from "./support/activity.js";
import { LARGE, SMALL } from "./support/display.js";
import {
  interactiveContext,
  KEYS,
  NOW,
  patient,
  plain,
  plainTheme,
  runningReviews,
  scoutSession,
  taskView,
} from "./support/inspection.js";
import { isRule, namingTheme, styleOf, terminalLayouts } from "./support/layout.js";

type Session = Pick<Awaited<ReturnType<typeof scoutSession>>, "children" | "pi">;

const SIZES = [LARGE, { rows: 18, columns: 64 }, SMALL, { rows: 45, columns: 110 }];
const BACK_HINT = /Esc\/Ctrl\+C\s+Back/;
const HINTS = [
  /←\/→\s+Switch\s+task/,
  /↑↓\s+Select/,
  /Enter\s+Details/,
  /H\s+History/,
  /P\s+Instructions/,
  /PgUp\/PgDn\s+Scroll/,
  /L\s+List/,
  BACK_HINT,
];
const COMPACT_HINTS = [/↑↓ Select · Enter Details · Esc Back/];
const hintsAt = (size: typeof LARGE) => (size === SMALL ? COMPACT_HINTS : HINTS);

/** From a task that was opened from the list. */
const toParent = [KEYS.escape, KEYS.escape];

const filler = (rows: number) => new Text(Array<string>(rows).fill("filler").join("\n"), 0, 0);

function fakeTerminal() {
  const size = { ...LARGE };
  let onInput = (_data: string) => {};
  let onResize = () => {};
  const terminal = new Proxy(size, {
    get: (target, key) => {
      if (key === "start") {
        return (input: typeof onInput, resized: typeof onResize) => {
          onInput = input;
          onResize = resized;
        };
      }
      return key in target ? Reflect.get(target, key) : () => undefined;
    },
  }) as unknown as Terminal;
  return {
    terminal,
    press: (key: string) => onInput(key),
    resize(next: typeof size) {
      Object.assign(size, next);
      onResize();
    },
  };
}

async function finishedReview() {
  const reply = Array.from({ length: 200 }, (_, index) => `row-${index + 1}`).join("\n");
  const session = await scoutSession({ reply, released: true });
  await session.pi.execute({ agent: "scout", task: "Review auth" }, interactiveContext(session.home.cwd));
  return session;
}

/** Runs /taskcrew as Pi does: the view takes the focus, and is disposed of once it calls `done`. */
async function openInspector({ pi }: Session, tui: TUI): Promise<Component> {
  let view: (Component & { dispose?(): void }) | undefined;
  const custom = (
    factory: (...args: unknown[]) => Component,
    options?: { overlay?: boolean; overlayOptions?: OverlayOptions },
  ) =>
    new Promise<unknown>((resolve) => {
      let closed = false;
      let overlay: OverlayHandle | undefined;
      const built = factory(tui, plainTheme, undefined, (result: unknown) => {
        closed = true;
        if (overlay) overlay.hide();
        else if (view) tui.setFocus(null);
        resolve(result);
        view?.dispose?.();
      });
      if (closed) return;
      view = built;
      if (options?.overlay) overlay = tui.showOverlay(view, options.overlayOptions);
      else tui.setFocus(view);
    });
  const ctx = { mode: "tui", hasUI: true, ui: { custom } };
  const handled = pi.extension.commands.get("taskcrew")?.handler("", ctx as never);
  await vi.waitFor(() => expect(view).toBeDefined(), patient);
  onTestFinished(async () => {
    tui.stop();
    for (const key of toParent) view?.handleInput?.(key);
    await handled;
  });
  return view as Component;
}

function leaveList({ children }: Session, press: (key: string) => void) {
  if (children.launches().length > 1) for (const key of TO_FIRST_TASK) press(key);
}

/** Opens /taskcrew in Pi's fullscreen renderer, laid out like Pi's chat viewport, above a footer of the given height. */
async function openFullscreen(session: Session, footerRows: number) {
  const { terminal, press, resize } = fakeTerminal();
  const tui = new TuiAltScreen(terminal, false);
  const dock = new VStack([
    { component: await openInspector(session, tui), shrink: 1, minSize: 3 },
    { component: filler(footerRows), shrink: 1, minSize: 0 },
  ]);
  const transcript = new ScrollView(filler(80), { follow: "end", primary: true });
  tui.setLayoutRoot(
    new VStack([
      { component: transcript, basis: 0, grow: 1, shrink: 1, minSize: 1 },
      { component: dock, basis: "auto", grow: 0, shrink: 1, minSize: 1 },
    ]),
  );
  tui.start();

  const screen = () => plain(tui.getScreenLines());
  leaveList(session, press);
  await vi.waitFor(() => expect(screen()).toMatch(HINTS[0]!), patient);
  return {
    transcript,
    screen,
    press,
    async resize(next: typeof LARGE) {
      resize(next);
      await vi.waitFor(() => expect(tui.getScreenLines()).toHaveLength(next.rows), patient);
      return screen();
    },
  };
}

/**
 * Opens /taskcrew in Pi's regular renderer, over a transcript longer than the screen. The editor has just closed a
 * popup of `popupRows` rows.
 */
async function openRegular(session: Session, { popupRows = 0 } = {}) {
  const { terminal, press } = fakeTerminal();
  const tui = new TuiMainScreen(terminal, false);
  const reply = new Text("", 0, 0);
  const editor = new Container();
  editor.addChild(filler(3 + popupRows));
  for (const component of [filler(60), reply, editor, filler(2)]) tui.addChild(component);

  const show = (component: Component) => {
    editor.clear();
    editor.addChild(component);
    tui.setFocus(component);
    tui.renderNow();
  };
  const prompt = filler(3);
  tui.start();
  tui.renderNow();
  show(prompt);
  const redraws = tui.fullRedraws;
  await openInspector(session, tui);
  tui.renderNow();
  const pressAndRender = (key: string) => {
    press(key);
    tui.renderNow();
  };
  leaveList(session, pressAndRender);
  return {
    show,
    prompt,
    scrollbackClears: () => tui.fullRedraws - redraws,
    screen: () => plain(tui.captureRenderState().previousLines.slice(-terminal.rows)),
    press: pressAndRender,
    stream(text: string) {
      reply.setText(text);
      tui.renderNow();
    },
  };
}

describe("the sections of the inspector", () => {
  const step = (number: number, state: "done" | "running" = "done") => ({
    name: "read",
    label: `Read step-${number}.ts`,
    args: `path: step-${number}.ts`,
    state,
    startedAt: NOW - 3_000,
    ...(state === "done" && { endedAt: NOW - 1_000, result: `result-${number}` }),
  });
  const task = taskView({
    id: "7",
    title: "Review auth",
    agent: "reviewer",
    startedAt: NOW - 581_000,
    model: "acme/fast",
    thinkingLevel: "high",
    usage: { input: 1234, output: 567, cacheRead: 0, cacheWrite: 0, cost: 0.0421, turns: 1 },
    tools: [1, 2, 3, 4, 5].map((number) => step(number)).concat(step(6, "running")),
    output: "Checking the narrow layout next.",
  });
  const newer = taskView({ id: "8", title: "Check types" });

  function inspect(view = task) {
    const { inspector, press } = inspectTasks([view, newer], { theme: namingTheme });
    return {
      rows: (...keys: string[]) =>
        press(...keys)
          .split("\n")
          .map((row) => row.trimEnd()),
      written: () => inspector.render(100).join("\n"),
    };
  }
  const indexOf = (rows: string[], pattern: RegExp) => rows.findIndex((row) => pattern.test(row));

  it("are the title opposite the status and time, then the agent, model, usage and position", () => {
    const rows = inspect().rows();

    const title = indexOf(rows, /^Review auth +▶ Running · 9m 41s$/);
    const activity = indexOf(rows, /^RECENT ACTIVITY\b/);
    expect(title).toBeGreaterThanOrEqual(0);
    expect(visibleWidth(rows[title]!)).toBe(100);
    expect(rows[title + 1]).toMatch(/^reviewer\b.* Task 2 of 2 · #7$/);
    expect(visibleWidth(rows[title + 1]!)).toBe(100);
    const secondary = rows.slice(title + 1, activity).join("\n");
    for (const text of ["acme/fast", "thinking high", "↑1.2k ↓567", "$0.0421"]) expect(secondary).toContain(text);
  });

  it.each(terminalLayouts)("fit the launch directory and output at $width columns in $palette", ({ width, theme }) => {
    const view = taskView({
      id: "7",
      kind: "shell",
      task: "npm test",
      cwd: join(homedir(), "acme-shop"),
      timeoutMs: 600_000,
      output: "PASS checkout",
    });
    const { inspector, screen } = inspectTasks([view, newer], { width, theme });
    const meta = screen()
      .split("\n")
      .find((row) => row.includes("Timeout"))!;
    expect(meta).toContain(`~${sep}acme-shop · Timeout 10m`);
    expect(meta).toMatch(/ +Task 2 of 2 · #7$/);
    expect(screen()).toMatch(/^OUTPUT ─+ Latest output$/m);
    if (theme === namingTheme) {
      expect(styleOf("Latest output", inspector.render(width).join("\n"))?.color).toBe("muted");
    }

    const cwd = join(homedir(), "界".repeat(80), "checkout");
    const commandOutput = { truncated: true, gap: false, missing: true, moreAvailable: false };
    inspector.update({ ...view, cwd, commandOutput });
    expect(screen()).toMatch(/^….*checkout · Timeout 10m +Task 2 of 2 · #7$/m);
    expect(screen()).toMatch(/^OUTPUT ─+ Latest output$/m);
    expect(screen()).toContain("earlier output is unavailable");
    expect(screen()).toContain(view.output);
    for (const info of [commandOutput, "unverified"] as const) {
      inspector.update({ ...view, commandOutput: info, output: "" });
      expect(screen()).toMatch(/^OUTPUT ─+ Unavailable$/m);
      expect(screen()).toContain("Command output is unavailable");
    }
  });

  it.each(terminalLayouts)("explain only the crew queue at $width columns in $palette", ({ width, theme }) => {
    const queued = taskView({ id: "1", status: "queued" });
    const { inspector, screen, press } = inspectTasks([queued], { width, theme });
    const waiting = "Waiting for a crew member slot.";
    const limit = "Commands do not count toward this limit.";
    expect(screen()).toContain("○ Queued");
    expect(screen()).toContain(`${waiting}\n${limit}`);
    if (theme === namingTheme) {
      const written = inspector.render(width).join("\n");
      expect(styleOf(waiting, written)?.color).toBe("warning");
      expect(styleOf(limit, written)?.color).toBe("muted");
    }
    expect(press("p")).not.toContain(waiting);
    expect(press("p")).toContain(waiting);
    for (const [view, label] of [
      [{ ...queued, dispatched: false }, "○ Preparing"],
      [{ ...queued, status: "running", dispatched: false }, "○ Preparing"],
      [{ ...queued, status: "running", dispatched: true }, "▶ Running"],
      [{ ...queued, kind: "shell", task: "npm test" }, "○ Preparing"],
    ] as const) {
      inspector.update(view);
      expect(screen()).toContain(label);
      expect(screen()).not.toContain(waiting);
      expect(screen()).not.toContain(limit);
    }
  });

  it("have the numbered actions with their durations below a heading that counts them", () => {
    const { rows } = inspect();
    const recent = rows();

    const heading = indexOf(recent, /^RECENT ACTIVITY +4 of 6 ─+ .*\b2 earlier\b/);
    expect(heading).toBeGreaterThan(0);
    expect(recent.slice(heading + 1, heading + 5)).toEqual([
      expect.stringMatching(/^ {2}3\. ▸ ✓ Read step-3\.ts +2s$/),
      expect.stringMatching(/^ {2}4\. ▸ ✓ Read step-4\.ts +2s$/),
      expect.stringMatching(/^ {2}5\. ▸ ✓ Read step-5\.ts +2s$/),
      expect.stringMatching(/^› 6\. ▸ ▶ Read step-6\.ts +3s$/),
    ]);

    const all = rows("h");
    expect(indexOf(all, /^› 6\. /) - indexOf(all, /^ACTIVITY LOG\b.*─/)).toBe(6);
  });

  it("number the actions by their place among all of them, also those no longer available", () => {
    const tools = [98, 99, 100].map((number) => ({ ...step(number), number }));

    const rows = inspect({ ...task, tools, toolCount: 100 }).rows();

    const shown = rows.join("\n");
    for (const number of [98, 99, 100]) expect(shown).toContain(` ${number}. ▸ ✓ Read step-${number}.ts`);
  });

  it("have the details of an action right below it, and above the message", () => {
    const rows = inspect().rows(KEYS.up, ENTER);

    const order = [
      /^› 5\. ▾ ✓ Read step-5\.ts/,
      /path: step-5\.ts/,
      /result-5/,
      /^ {2}6\. ▸ ▶ Read step-6\.ts/,
      /^LATEST AGENT MESSAGE ─+$/,
      /^Checking the narrow layout next\.$/,
    ].map((pattern) => indexOf(rows, pattern));
    expect(order).not.toContain(-1);
    expect(order).toEqual(order.toSorted((a, b) => a - b));
  });

  it("end with the final result once the task has completed", () => {
    const rows = inspect({ ...task, status: "completed", endedAt: NOW, output: "All checks pass." }).rows();

    const heading = indexOf(rows, /^FINAL RESULT ─+$/);
    expect(visibleWidth(rows[heading] ?? "")).toBe(100);
    expect(rows[heading + 1]).toBe("All checks pass.");
    expect(rows.join("\n")).not.toContain("LATEST AGENT MESSAGE");
  });

  it("are told apart by weight and color, with a background for the selected action only", () => {
    const { rows, written } = inspect();
    expect(rows().some(isRule)).toBe(true);
    const shown = written();

    expect(styleOf("Review auth", shown)?.bold).toBe(true);
    for (const text of ["reviewer", "acme/fast", "Task 2 of 2"]) {
      expect(styleOf(text, shown)).toMatchObject({ bold: false, color: expect.stringMatching(/^(?:muted|dim)$/) });
    }
    for (const heading of ["RECENT ACTIVITY", "LATEST AGENT MESSAGE"]) {
      expect(styleOf(heading, shown)?.color).toBe("accent");
    }
    expect(styleOf("Read step-6.ts", shown)?.background).toBeDefined();
    expect(styleOf("Read step-5.ts", shown)?.background).toBeUndefined();
  });
});

it("opens no view and sends no notification in RPC mode, before or after a task has run", async () => {
  const { home, pi } = await scoutSession({ released: true });
  const ui = { custom: vi.fn(), notify: vi.fn() };
  const inspect = () => pi.extension.commands.get("taskcrew")!.handler("", { mode: "rpc", hasUI: true, ui } as never);

  await inspect();
  await pi.execute({ agent: "scout", task: "Review auth" }, interactiveContext(home.cwd));
  await inspect();

  expect(ui.custom).not.toHaveBeenCalled();
  expect(ui.notify).not.toHaveBeenCalled();
});

describe("the inspector in Pi's fullscreen layout", { timeout: 20_000 }, () => {
  it.each([2, 3])("shows the task title and every key hint at each size above a %i-row footer", async (footerRows) => {
    const { resize } = await openFullscreen(await runningReviews(), footerRows);

    for (const size of SIZES) {
      const screen = await resize(size);
      for (const text of [/\b2 of 2\b/, ...hintsAt(size)]) expect(screen).toMatch(text);
    }
  });

  it("keeps every key hint when other extensions leave it less room than it asked for", async () => {
    const { resize } = await openFullscreen(await runningReviews(), 6);

    for (const size of SIZES) {
      const screen = await resize(size);
      for (const hint of hintsAt(size)) expect(screen).toMatch(hint);
    }
  });

  it("shows and pages the output at 40x10, and the full layout again once the terminal grows", async () => {
    const { resize, screen, press } = await openFullscreen(await finishedReview(), 3);

    expect(await resize(SMALL)).toMatch(/^row-200$/m);
    press(KEYS.pageUp);
    await vi.waitFor(() => expect(screen()).not.toContain("row-200"), patient);
    expect(screen()).toMatch(/^row-19\d$/m);
    press(KEYS.pageDown);
    await vi.waitFor(() => expect(screen()).toContain("row-200"), patient);

    const grown = await resize(LARGE);
    for (const text of [/\bTask 1 of 1\b/, /row-200/, ...HINTS]) expect(grown).toMatch(text);
    press("p");
    await vi.waitFor(() => expect(screen()).toContain("Review auth"), patient);
  });

  it("gives the page keys to the inspector while it is open and to the transcript once it closes", async () => {
    const { transcript, screen, press } = await openFullscreen(await finishedReview(), 2);
    await vi.waitFor(() => expect(screen()).toContain("row-200"), patient);
    const transcriptEnd = transcript.scrollTop;

    press(KEYS.pageUp);
    await vi.waitFor(() => expect(screen()).not.toContain("row-200"), patient);
    press(KEYS.pageDown);
    await vi.waitFor(() => expect(screen()).toContain("row-200"), patient);
    expect(transcript.scrollTop).toBe(transcriptEnd);

    press(KEYS.escape);
    press(KEYS.pageUp);
    expect(transcript.scrollTop).toBeLessThan(transcriptEnd);
  });
});

describe("the result of a call in Pi's transcript", { timeout: 20_000 }, () => {
  async function transcriptOf(text: string, tasks: Partial<TaskView>[]) {
    initTheme();
    const { home, pi } = await scoutSession();
    const definition = pi.extension.tools.get("subagent")?.definition;
    const tui = new TuiMainScreen(fakeTerminal().terminal, false);
    const row = new ToolExecutionComponent("subagent", "call", {}, {}, definition, tui, home.cwd);
    const content = [{ type: "text", text }];
    const views = tasks.map((task) => taskView(task));
    const details = describeCall("single", views, { content, isError: true });
    row.updateResult({ content, details, isError: true });
    return row.render(200).join("\n");
  }

  it("shows a size-limit error above the reply that is over the limit", async () => {
    const task: Partial<TaskView> = { status: "completed", output: "Final notes" };
    const transcript = plain([await transcriptOf("The result is over the limit.", [task])]);

    expect(transcript).toMatch(/over the limit[\s\S]*✓ Completed +Crew scout[\s\S]*Final notes/);
  });

  it("shows the error of a failed task once", async () => {
    const task: Partial<TaskView> = { status: "failed", error: "model exploded" };
    const transcript = await transcriptOf('Agent "scout" failed: model exploded', [task]);

    expect(transcript.match(/model exploded/g)).toHaveLength(1);
  });

  it("sends no control sequence of an error to the terminal", async () => {
    const transcript = await transcriptOf("Unknown agent\x1b[2J\x1b[3J\x07 in\nthis project", []);

    expect(plain([transcript])).toMatch(/Unknown agent {1,2}in *\n +this project/);
    expect(transcript).not.toMatch(/\x1b\[[23]J|\x07/);
  });
});

describe("the inspector in Pi's regular layout", { timeout: 20_000 }, () => {
  it("keeps the scrollback while a long parent reply streams underneath", async () => {
    const { press, screen, scrollbackClears, stream } = await openRegular(await runningReviews());

    const lines = Array.from({ length: 80 }, (_, index) => `reply-${index + 1}`);
    lines.forEach((_, index) => stream(lines.slice(0, index + 1).join("\n")));

    expect(screen()).toMatch(/\bTask 2 of 2\b/);
    expect(screen()).not.toContain("reply-");
    toParent.forEach(press);
    expect(screen()).toContain("reply-80");
    expect(scrollbackClears()).toBe(0);
  });

  it("keeps the scrollback when Pi's content got shorter before it opened", async () => {
    const { press, screen, scrollbackClears } = await openRegular(await runningReviews(), { popupRows: 6 });

    for (const text of [/\bTask 2 of 2\b/, ...HINTS]) expect(screen()).toMatch(text);
    toParent.forEach(press);

    expect(screen()).not.toMatch(BACK_HINT);
    expect(scrollbackClears()).toBe(0);
  });

  it("makes way for a dialog and returns once the dialog closes", async () => {
    const { prompt, screen, show } = await openRegular(await runningReviews());

    show(new Text("Run project agent?", 0, 0));
    expect(screen()).toContain("Run project agent?");
    expect(screen()).not.toMatch(/\bTask 2 of 2\b/);

    show(prompt);
    expect(screen()).toMatch(/\bTask 2 of 2\b/);
  });
});
