import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, getCurrentTools } from "@earendil-works/pi-ai";
import {
  Theme,
  type ExtensionFactory,
  type ExtensionUIContext,
  type ThemeBg,
  type ThemeColor,
} from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import { COMMAND_OUTPUT_LIMITS } from "../src/command-output.js";
import { readConfig } from "../src/config.js";
import { createInspector } from "../src/inspector.js";
import { renderLive } from "../src/renderer.js";
import { completionMessages, observeConversation, waitForCompletion } from "./support/background-conversation.js";
import { completed, globalAgentsDir, holdRuns, waitForStartedTasks, writeAgent } from "./support/delegation.js";
import { gate, PARENT_REPLY, scout, waitForSettingsFeedback } from "./support/display.js";
import { ENTER, inspectTasks } from "./support/activity.js";
import { KEYS, NOW, plain, taskView } from "./support/inspection.js";
import { namingTheme, styleOf } from "./support/layout.js";
import { suiteTimeout } from "./support/ownership.js";
import {
  approvalDialog,
  chooseSetting,
  confirmManagedCommands,
  expectReceipt,
  heldCommand,
  managedCommands,
  shellHome,
  shellSession,
} from "./support/shell-session.js";
import { within } from "./support/task-lifecycle.js";
import { withPendingWork, writeFileIn } from "./support/temp-dir.js";

vi.mock("../src/runner.js");
vi.hoisted(() => vi.stubEnv("FORCE_COLOR", "3"));

const crew = taskView({
  id: "1",
  title: "Review cart",
  task: "Read the cart handler and report what changed.",
  mode: "background",
  startedAt: NOW - 8000,
  tools: [{ name: "read", state: "running", label: "Read cart.ts" }],
  output: "The cart uses the current quantity.",
});
const command = taskView({
  id: "2",
  kind: "shell",
  title: "Check checkout",
  task: "npm test",
  agent: "",
  mode: "background",
  startedAt: NOW - 5000,
  output: "PASS checkout.test.ts",
});
const dimensions = [60, 110].flatMap((width) => [
  { width, palette: "color", theme: namingTheme },
  { width, palette: "monochrome", theme: undefined },
]);

function expectFits(rows: readonly string[], width: number) {
  expect(rows.filter((row) => visibleWidth(row) > width)).toEqual([]);
}

async function displayPi(
  home: Awaited<ReturnType<typeof shellHome>>,
  { width, palette }: (typeof dimensions)[number],
  after: ExtensionFactory[] = [],
) {
  let ui!: ExtensionUIContext;
  const pi = await shellSession(home, {
    after: [
      ...after,
      (api) => {
        api.on("session_start", (_event, ctx) => {
          ui = ctx.ui;
        });
      },
    ],
  });
  const unset = Object.fromEntries(Object.keys(ui.theme.colors).map((token) => [token, ""])) as Record<
    ThemeColor | ThemeBg,
    string
  >;
  expect(ui.setTheme(palette === "color" ? "dark" : new Theme(unset, unset, "truecolor")).success).toBe(true);
  pi.resize({ columns: width, rows: 44 });
  return { ...pi, theme: ui.theme };
}

function expectDispatchStyle(line: string, theme: Theme, action: string, name: string, title: string) {
  const muted = styleOf("sample", theme.fg("muted", "sample"))?.color;
  const accent = styleOf("sample", theme.fg("accent", "sample"))?.color;
  expect(muted).toBeDefined();
  expect(accent).toBeDefined();
  expect(styleOf(action, line)).toMatchObject({ bold: false, color: muted });
  expect(styleOf(name, line)?.color).toBe(accent);
  expect(styleOf(title, line)?.bold).toBe(true);
}

describe.each(dimensions)("$width columns in $palette", ({ width, theme }) => {
  it("keeps stable numbers, BG markers and distinct Crew and Command labels on the board and in the task list", () => {
    const inspector = createInspector({ now: () => NOW, height: 24, onClose: () => {}, ...(theme && { theme }) });
    const updated = { ...command, output: "PASS cart.test.ts" };
    for (const view of [crew, command, updated]) inspector.update(view);
    inspector.openList();
    const board = renderLive([crew, updated], { now: NOW, width, rows: 24, ...(theme && { theme }) });
    for (const rows of [board, inspector.render(width)]) {
      expectFits(rows, width);
      const rendered = plain(rows);
      expect(rendered).toMatch(/(?:#1\b[^\n]*BG|BG[^\n]*#1\b)/);
      expect(rendered).toMatch(/(?:#2\b[^\n]*BG|BG[^\n]*#2\b)/);
      expect(rendered).toMatch(/\bCrew +scout\b/);
      expect(rendered).toMatch(/\bCommand +npm test\b/);
      expect(rendered).toMatch(/\b8s\b/);
      expect(rendered).toMatch(/\b5s\b/);
      if (width === 110) expect(rendered).toContain("Read cart.ts");
      if (theme) {
        expect(styleOf("Crew ", rows.join("\n"))?.color).toBe("muted");
        expect(styleOf("npm test", rows.join("\n"))?.color).toBe("accent");
        expect(styleOf(crew.title!, rows.join("\n"))?.bold).toBe(true);
      }
    }
  });

  it("distinguishes retained output with an available full log from a truncated view whose full log is unavailable", () => {
    for (const [missing, retained] of [
      [false, true],
      [true, true],
      [true, false],
    ] as const) {
      const view = {
        ...command,
        output: retained ? command.output : "",
        commandOutput: { truncated: retained, gap: missing, missing, moreAvailable: !missing },
      };
      const { screen } = inspectTasks([view], { width, ...(theme && { theme }) });
      const rendered = screen();
      expectFits(rendered.split("\n"), width);
      expect(rendered).toMatch(/\bCommand\b[^\n]*Background/i);
      expect(rendered).toContain("npm test");
      expect(rendered).toMatch(/\b5s\b/);
      const missingFullLog =
        /(?:full (?:output|log)|earlier output)[^\n]*(?:unavailable|missing)|(?:unavailable|missing)[^\n]*(?:output|log)/i;
      if (retained) {
        expect(rendered).toContain(command.output);
        expect(rendered).toMatch(/earlier output omitted|truncat/i);
        if (missing) expect(rendered).toMatch(missingFullLog);
        else expect(rendered).not.toMatch(missingFullLog);
      } else {
        expect(rendered).toMatch(/output (?:is )?(?:unavailable|missing)|no output (?:is )?available/i);
      }
      expect(rendered).not.toMatch(/\bthinking\b|\b\d+ calls?\b/i);
    }
  });

  it("preserves crew activity, instructions and the final reply under the same task number", () => {
    const { inspector, screen, press } = inspectTasks([crew], { width, ...(theme && { theme }) });
    const reply = "Cart review complete: no duplicate charges.";
    inspector.update({
      ...crew,
      status: "completed",
      endedAt: NOW,
      output: reply,
      tools: [{ ...crew.tools[0]!, state: "done" }],
    });
    const finished = screen();
    expectFits(finished.split("\n"), width);
    expect(finished).toMatch(/\bCrew member\b[^\n]*Background/i);
    expect(finished).toContain("#1");
    expect(finished).toContain("Read cart.ts");
    expect(finished).toContain(reply);
    const instructions = press("p");
    expectFits(instructions.split("\n"), width);
    expect(instructions).toContain("#1");
    expect(instructions.replace(/\s+/g, " ")).toContain(crew.task);
  });
});

it.each(dimensions)(
  "fits the new execution settings and key hints at $width columns in $palette",
  suiteTimeout,
  async (size) => {
    const pi = await displayPi(await shellHome({}), size);
    await withPendingWork(async (track) => {
      track(pi.session.prompt("/taskcrew settings"), pi.close);
      await waitForSettingsFeedback(pi, /TASKCREW +Settings\b/, /Max concurrent crew members +4\b/);
      const screen = pi.screen();
      expectFits(screen.split("\n"), size.width);
      expect(screen).toMatch(/Managed commands +Off\b/);
      expect(screen).toMatch(/Auto-background commands +Off\b/);
      expect(screen).toMatch(/\bEsc\S* Back\b/);
      await chooseSetting(pi, "Managed commands", "On");
      await waitForSettingsFeedback(pi, "Enable managed commands?");
      expectFits(pi.screen().split("\n"), size.width);
      await confirmManagedCommands(pi, "Cancel");
    });
  },
);

it.each(dimensions)(
  "distinguishes preparing and queued crew from styled dispatch at $width columns in $palette",
  suiteTimeout,
  async (size) => {
    const home = await shellHome({ maxConcurrency: 1 });
    await writeAgent(globalAgentsDir(home), "scout");
    const pi = await displayPi(home, size);
    const runs = holdRuns();
    await withPendingWork(async (track) => {
      const turn = track(
        pi.prompt(
          fauxToolCall("subagent", {
            tasks: [
              { ...scout("Read cart."), title: "Review cart" },
              { ...scout("Read totals."), title: "Review totals" },
            ],
          }),
        ),
        () => pi.session.abort(),
      );
      await waitForStartedTasks(runs, 1);
      await vi.waitFor(() => expect(pi.screen()).toMatch(/Preparing (?:crew member )?scout/i));
      expect(pi.screen()).not.toContain("Dispatched crew member");
      runs[0]!.options.onStart?.();
      await vi.waitFor(() => expect(pi.screen()).toMatch(/Dispatched crew member scout[^\n]*Review cart/));
      expect(pi.screen()).toMatch(/Queued (?:crew member )?scout[^\n]*Review totals/i);
      expect(pi.screen()).not.toMatch(/Dispatched crew member scout[^\n]*Review totals/);
      expectFits(pi.screen().split("\n"), size.width);
      if (size.palette === "color") {
        const dispatch = pi
          .written()
          .split("\n")
          .findLast((line) => /Dispatched crew member/.test(line))!;
        expectDispatchStyle(dispatch, pi.theme, "Dispatched crew member", "scout", "Review cart");
      }
      runs[0]!.finish(completed("Cart checked."));
      await waitForStartedTasks(runs, 2);
      runs[1]!.options.onStart?.();
      runs[1]!.finish(completed("Totals checked."));
      await within(turn, "returning both crew replies");
    });
  },
);

it.each(dimensions)(
  "does not label a command as started while a Pi decision is pending or after denial at $width columns in $palette",
  suiteTimeout,
  async (size) => {
    const question = "Project policy: approve echo checkout?";
    const policy: ExtensionFactory = (api) => {
      api.on("tool_call", async ({ toolName, input }, ctx) => {
        if (toolName === "taskcrew_command" && input.command === "echo checkout") {
          const decision = await ctx.ui.select(question, ["Deny", "Allow"]);
          if (decision !== "Allow") return { block: true, reason: "Denied by project policy" };
        }
      });
    };
    const pi = await displayPi(await shellHome(), size, [policy]);
    await withPendingWork(async (track) => {
      const turn = pi.startCommand(track, "taskcrew_command", { command: "echo checkout" }, "denied", () => {
        if (pi.screen().includes(question)) pi.press(KEYS.escape);
      });
      await vi.waitFor(() => expect(pi.screen()).toContain(question));
      expect(pi.screen()).not.toContain("Started command");
      expectFits(pi.screen().split("\n"), size.width);
      pi.press(ENTER);
      await within(turn, "denying the pending command");
      expect(await pi.result("denied")).toMatchObject({
        isError: true,
        text: expect.stringContaining("Denied by project policy"),
      });
      await vi.waitFor(() => expect(pi.screen()).toMatch(/Denied[^\n]*echo checkout|echo checkout[^\n]*Denied/i));
      expect(pi.screen()).not.toContain("Started command");
    });
  },
);

it.each(dimensions)(
  "styles command dispatch after execution at $width columns in $palette",
  suiteTimeout,
  async (size) => {
    const confirm = vi.fn(async () => false);
    const pi = await displayPi(await shellHome(), size, [approvalDialog(confirm)]);
    const result = await pi.command("taskcrew_command", { command: "printf checks" }, "started");
    expect(result).toMatchObject({ isError: false, text: expect.stringContaining("checks") });
    expect(confirm).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(pi.history()).toMatch(/Started command +printf checks/));
    expectFits(pi.screen().split("\n"), size.width);
    const line =
      pi
        .written()
        .split(/[\r\n]|\x1b\[[\d;]*[ABGH]/)
        .findLast((row) => /Started command +printf checks/.test(plain([row]))) ?? "";
    const title = / — (.+?)\s*$/.exec(plain([line]))?.[1];
    expect(title, "a separate command dispatch title").toBeTruthy();
    if (size.palette === "color") expectDispatchStyle(line, pi.theme, "Started command", "printf checks", title!);
  },
);

it.each(dimensions)(
  "shows the command timeout, live output and individual cancellation prompt at $width columns in $palette",
  suiteTimeout,
  async (size) => {
    const home = await shellHome();
    const pi = await displayPi(home, size);
    await writeFileIn(home.cwd, "progress.txt", "Checking the cart\n");
    const work = heldCommand(home.cwd, "inspect", "process.stdout.write(fs.readFileSync('progress.txt'));");
    await withPendingWork(async (track) => {
      const turn = pi.startCommand(
        track,
        "taskcrew_command",
        { command: work.command, timeout: 75, background: true },
        "inspect",
        work.release,
      );
      const task = expectReceipt(await pi.result("inspect"));
      const final = track(pi.lifecycle.wait(task), () => {});
      await within(turn, "the parent reply before inspecting the command");
      track(pi.session.prompt("/taskcrew"), pi.close);
      await vi.waitFor(() => expect(pi.screen()).toMatch(/^← (?:Conversation|Task list)\b/m));
      if (new RegExp(`^ *[›❯] +#${task}\\b`, "m").test(pi.screen())) pi.press(ENTER);
      await vi.waitFor(() => expect(pi.screen()).toContain("Checking the cart"));
      expect(pi.screen()).toMatch(/Timeout:? +(?:75\s*s|1m\s*15s|75 seconds|0?1:15)\b/i);
      expect(pi.screen()).toMatch(/\b\d+\s*s\b/);
      expect(pi.screen()).not.toMatch(/thinking|recent activity|\b\d+ calls?\b/i);
      pi.press("x");
      const confirmation = new RegExp(`^ *Cancel #${task}\\b`, "im");
      await vi.waitFor(() => expect(pi.screen()).toMatch(confirmation));
      expectFits(pi.screen().split("\n"), size.width);
      pi.press("n");
      await vi.waitFor(() => expect(pi.screen()).not.toMatch(confirmation));
      expect(pi.screen()).toContain("Checking the cart");
      await work.release();
      await expect(within(final, "the inspected command finishing")).resolves.toMatchObject({ status: "completed" });
    });
  },
);

it.each(dimensions)(
  "keeps running tasks on the board and list across real turns and displays one compact mixed completion at $width columns in $palette",
  suiteTimeout,
  async (size) => {
    const home = await shellHome({ ...managedCommands, subagentExecution: "foreground" });
    await writeAgent(globalAgentsDir(home), "scout");
    const observed = observeConversation();
    const pi = await displayPi(home, size, [observed.extension]);
    const work = heldCommand(
      home.cwd,
      "checkout",
      "console.log('Checking checkout');",
      "console.log('Checkout check failed.'); process.exitCode = 1;",
    );
    const runs = holdRuns();
    const finishReply = gate();
    await withPendingWork(async (track) => {
      const turn = track(
        pi.prompt(
          fauxToolCall("subagent", { ...scout("Review cart."), title: "Review cart" }),
          fauxToolCall("subagent", { ...scout("Review totals."), title: "Review totals" }, { id: "totals" }),
          fauxToolCall(
            "taskcrew_command",
            { command: work.command, timeout: 75, background: true },
            { id: "checkout" },
          ),
        ),
        async () => {
          await work.release();
          await pi.session.abort();
        },
      );
      await waitForStartedTasks(runs, 2);
      for (const run of runs) run.options.onStart?.();
      const move = track(pi.session.prompt("/taskcrew"), pi.close);
      await vi.waitFor(() => expect(pi.screen()).toMatch(/^← Conversation\b/m));
      const selectedTotals = /^ *[›❯] +#\d+\b[^\n]*Review totals/m;
      if (!selectedTotals.test(pi.screen())) pi.press(KEYS.down);
      await vi.waitFor(() => expect(pi.screen()).toMatch(selectedTotals));
      pi.press("b");
      const crewNumber = expectReceipt(await pi.result("totals"));
      pi.press(KEYS.escape);
      await within(move, "returning after moving the totals review");
      const commandNumber = expectReceipt(await pi.result("checkout"));
      expect(crewNumber).not.toBe(commandNumber);
      const final = track(pi.lifecycle.wait(commandNumber), work.release);
      const foreground = runs.find(({ options }) => options.task === "Review cart.")!;
      const background = runs.find(({ options }) => options.task === "Review totals.")!;
      foreground.finish(completed("Cart review ready."));
      await within(turn, "the parent reply with two tasks still running");

      const assertRunning = () => {
        const lines = pi.screen().split("\n");
        for (const [number, label] of [
          [crewNumber, /\bCrew +scout\b/],
          [commandNumber, /\bCommand +\S/],
        ] as const) {
          const row = lines.find(
            (line) => new RegExp(`#${number}\\b`).test(line) && label.test(line) && /\bRunning\b/i.test(line),
          );
          expect(row ?? "", `the running ${label} row for #${number}\n${pi.screen()}`).toMatch(/\bBG\b/);
          expect(row ?? "").toMatch(/\b\d+\s*s\b/);
        }
        expectFits(lines, size.width);
      };
      for (const activity of ["Read cart.ts", "Read totals.ts"]) {
        background.options.onProgress?.({
          usage: completed("").usage,
          output: "Checking totals",
          tools: [{ name: "read", state: "running", label: activity }],
        });
        await vi.waitFor(assertRunning);
        if (size.width === 110) await vi.waitFor(() => expect(pi.screen()).toContain(activity));
        const list = track(pi.session.prompt("/taskcrew"), pi.close);
        await vi.waitFor(() => expect(pi.screen()).toMatch(/^← Conversation\b/m));
        assertRunning();
        pi.press(KEYS.escape);
        await within(list, "returning from the task list");
        if (activity === "Read cart.ts") {
          await track(pi.prompt(), () => pi.session.abort());
          await vi.waitFor(assertRunning);
        }
      }
      await vi.waitFor(() => {
        expect(pi.history()).toMatch(/Started command/);
        expect(pi.history()).toMatch(/Dispatched crew member scout[^\n]*Review cart/);
        expect(pi.history()).toContain("Cart review ready.");
        expect(pi.history()).not.toContain("Background results");
      });

      const replying = gate();
      pi.model.setResponses([
        async () => {
          replying.open();
          await finishReply.opened;
          return fauxAssistantMessage("Unrelated question answered.");
        },
        fauxAssistantMessage("I have the background results."),
      ]);
      const activeTurn = track(pi.session.prompt("Answer an unrelated question."), finishReply.open);
      await within(replying.opened, "the unrelated model request");
      background.finish(completed("Totals review ready."));
      await work.release();
      await expect(within(final, "the command finishing with a failure")).resolves.toMatchObject({ status: "failed" });
      await expect(within(pi.lifecycle.wait(crewNumber), "the crew member finishing")).resolves.toMatchObject({
        status: "completed",
      });
      expect(pi.session.isStreaming).toBe(true);
      finishReply.open();
      await within(activeTurn, "finishing the unrelated turn");

      const request = await waitForCompletion(observed, "Checkout check failed.");
      const group = completionMessages(request, "Checkout check failed.");
      expect(group).toHaveLength(1);
      expect(group).toEqual(completionMessages(request, "Totals review ready."));
      await within(pi.session.waitForIdle(), "settling the grouped completion turn");
      await track(pi.prompt(), () => pi.session.abort());
      await vi.waitFor(() => expect(pi.screen()).toContain(PARENT_REPLY));
      const text = pi.history();
      expect(text.match(/Dispatched crew member scout[^\n]*Review cart/g)).toHaveLength(1);
      expect(text.match(/Cart review ready\./g)).toHaveLength(1);
      const groups = text.split(/^ *TASKCREW +Background results\b/im);
      expect(groups).toHaveLength(2);
      const [heading, ...rows] = groups[1]!.split("\n");
      expect(heading).toMatch(/\b1 completed\b/i);
      expect(heading).toMatch(/\b1 failed\b/i);
      const taskRows = rows.filter((row) => /#\d+\b/.test(row) && /\b(?:Crew|Command)\s+\S/.test(row));
      expect(taskRows).toHaveLength(2);
      expect(taskRows.find((row) => new RegExp(`#${crewNumber}\\b`).test(row))).toMatch(/\bCrew +scout\b/);
      expect(taskRows.find((row) => new RegExp(`#${commandNumber}\\b`).test(row))).toMatch(/\bCommand +\S/);
      for (const reply of ["Totals review ready.", "Checkout check failed."]) {
        expect(text.split(reply)).toHaveLength(2);
      }
      expectFits(pi.screen().split("\n"), size.width);
    });
  },
);

it(
  "documents command discovery, trusted opt-in, compatibility and output retention that agree with the running extension",
  suiteTimeout,
  async () => {
    const docs = join(import.meta.dirname, "..");
    const readme = (await readFile(join(docs, "README.md"), "utf8")).replaceAll("\r\n", "\n");
    const architecture = await readFile(join(docs, "ARCHITECTURE.md"), "utf8");
    const glossary = await readFile(join(docs, "..", "GLOSSARY.md"), "utf8");
    const overview = await readFile(join(docs, "..", "README.md"), "utf8");
    const home = await shellHome({});
    const crewTools = ["subagent", "taskcrew_control"];
    const taskTools = [...crewTools, "taskcrew_command", "taskcrew_output"];
    let registered: string[] = [];
    const pi = await shellSession(home, {
      after: [
        (api) => {
          api.on("session_start", () => {
            registered = api.getCommands().map(({ name }) => name);
          });
        },
      ],
    });
    const { commands } = await readConfig(home);
    expect.soft(commands).toEqual({ enabled: false, autoBackgroundSeconds: "off" });
    expect.soft(pi.session.getAllTools().map(({ name }) => name)).toEqual(expect.arrayContaining(taskTools));
    expect.soft(registered).toContain("taskcrew");
    const enabled = await shellSession(await shellHome());
    for (const [host, expected] of [
      [pi, crewTools],
      [enabled, taskTools],
    ] as const) {
      await host.prompt();
      const modelTools = getCurrentTools(host.requests.at(-1)!.messages).map(({ name }) => name);
      expect.soft(modelTools.filter((name) => taskTools.includes(name)).sort()).toEqual([...expected].sort());
    }
    const required = [
      ...taskTools.map((name) => new RegExp(`\`${name}\``)),
      /\/taskcrew settings/,
      /(?:Tab\b[^\n]*\bTab|\bTab twice)/i,
      /Managed commands[^\n]*Off[^\n]*default/i,
      /\bcommands\.enabled\b/,
      /\btrusted\b/i,
      /\bOn · Unavailable\b/,
      /compatible (?:local )?(?:Pi )?(?:terminal|session)/i,
      /\bRPC\b/i,
      /custom Bash|Bash replacement/i,
      /without asking (?:you )?to approve each|no per-command (?:TaskCrew )?(?:prompts|approval)/i,
      /Bash-only|protect only Pi[’']s Bash/i,
      /\btool (?:call |result )?hooks?\b/i,
      /native Bash/i,
      /`!`.*`!!`/,
      /immediate|without (?:reloading|a reload)/i,
      /(?:existing|running|ongoing) tasks[^.\n]*(?:continue|keep running|are not stopped)|(?:does not stop|without stopping)[^.\n]*(?:tasks|commands)/i,
      /Max concurrent crew members/,
      /Auto-background commands[^\n]*Off[^\n]*default/i,
      /Background shortcut/,
    ];
    expect.soft(required.filter((phrase) => !phrase.test(readme))).toEqual([]);
    const output =
      readme.split(/^#{1,3} /m).find((section) => section.startsWith("Output limits and retention\n")) ?? "";
    expect.soft(output, "the Output limits and retention section").not.toBe("");
    const limits = COMMAND_OUTPUT_LIMITS;
    const documentedLimits = (
      [
        [limits.recentLines, "lines"],
        [limits.recentBytes / 1024, "Ki?B"],
        [limits.success.lines, "lines"],
        [limits.success.chars, "characters?"],
        [limits.failure.lines, "lines"],
        [limits.failure.chars, "characters?"],
        [limits.groupedChars, "characters?"],
        [limits.pageLines, "lines"],
        [limits.pageChars, "characters?"],
        [limits.perCommand / 1024 ** 2, "Mi?B per command"],
        [limits.perSession / 1024 ** 2, "Mi?B per session"],
      ] as const
    ).map(
      ([value, unit]) => new RegExp(`\\b${value.toLocaleString("en-US").replaceAll(",", ",?")}[ -]${unit}\\b`, "i"),
    );
    expect.soft(documentedLimits.filter((limit) => !limit.test(readme))).toEqual([]);
    const retention = [
      /overflow/i,
      /private|privacy/i,
      /shutdown/i,
      /abandoned/i,
      /oldest completed/i,
      /never (?:remove|evict)[^\n]*active|active logs[^\n]*not (?:removed|evicted)/i,
      /no permanent|not (?:keep|store)[^\n]*permanent/i,
    ];
    expect.soft(retention.filter((topic) => !topic.test(output))).toEqual([]);
    expect
      .soft(
        architecture
          .split("\n")
          .some((line) => /COMMAND_OUTPUT_LIMITS.*\]\(src\/command-output\.ts(?:#[^)]+)?\)/.test(line)),
      )
      .toBe(true);
    expect.soft(/\]\(tests\/(?:background-shell|command-output)\.test\.ts\)/.test(architecture)).toBe(true);
    expect.soft(/Demo only|Simulate failure|Main agent: busy · release/.test(readme)).toBe(false);
    expect.soft(/\*\*Managed command\*\*/i.test(glossary)).toBe(true);
    expect.soft(/TaskCrew[^\n]*background/i.test(overview)).toBe(true);
  },
);
