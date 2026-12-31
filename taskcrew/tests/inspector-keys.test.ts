import { KeybindingsManager, TUI_KEYBINDINGS, type KeybindingsConfig } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import { createInspector } from "../src/inspector.js";
import { ENTER, progressOf, toolEnd, toolStart } from "./support/activity.js";
import { LARGE, openPi, PARENT_REPLY, scout, tasks as reviews } from "./support/display.js";
import { KEYS, NOW, plain, scoutHome, taskView } from "./support/inspection.js";
import { writeFileIn } from "./support/temp-dir.js";

vi.mock("../src/runner.js");

const CTRL_C = "\x03";
const TAB = "\t";
const LETTERS: KeybindingsConfig = { "tui.select.up": "k", "tui.select.down": "j" };
const BOTH: KeybindingsConfig = { "tui.select.up": ["up", "k"], "tui.select.down": ["down", "j"] };
const COMPACT = [
  ["narrow", { width: 50 }],
  ["short", { height: 8 }],
] as const;
const selectedIn = (screen: string) => screen.match(/^› (\S+)/m)?.[1];

function open(bindings?: KeybindingsConfig, { width = 110, height = 30 } = {}) {
  const onClose = vi.fn();
  const keybindings = bindings && new KeybindingsManager(TUI_KEYBINDINGS, bindings);
  const inspector = createInspector({ now: () => NOW, height, onClose, ...(keybindings && { keybindings }) });
  const reads = Array.from({ length: 6 }, (_, index) => [
    toolStart(`${index}`, "read", { path: `part-${index}.ts` }),
    toolEnd(`${index}`, "read", `result-${index}`),
  ]);
  const { tools } = progressOf(...reads.flat());
  for (let id = 1; id <= 40; id++) inspector.update(taskView({ id: `${id}`, task: "Original wording", tools }));
  inspector.openList();
  const press = (...keys: string[]) => {
    keys.forEach((key) => inspector.handleInput(key));
    return plain(inspector.render(width));
  };
  return { press, onClose };
}

const hintsIn = (screen: string) =>
  screen
    .slice(screen.lastIndexOf("─") + 1)
    .replace(/ +Read-only$/, "")
    .trim()
    .replace("\n", " · ");

describe("the key hints", () => {
  const OWN = { list: "Tab Run/Session · F Filter", task: "H History · P Instructions" };
  const DEFAULTS = [
    `↑↓ Select · Enter Inspect · ${OWN.list} · PgUp/PgDn Scroll · Esc/Ctrl+C Back`,
    `←/→ Switch task · ↑↓ Select · Enter Details · ${OWN.task} · PgUp/PgDn Scroll · L List · Esc/Ctrl+C Back`,
  ] as const;

  it.each<[what: string, bindings: KeybindingsConfig | undefined, list: string, task: string]>([
    ["Pi's defaults", {}, ...DEFAULTS],
    ["Pi's defaults without a keybindings manager", undefined, ...DEFAULTS],
    [
      "replacements",
      { ...LETTERS, "tui.select.confirm": "space", "tui.select.pageUp": "ctrl+u", "tui.select.pageDown": "ctrl++" },
      `k/j Select · Space Inspect · ${OWN.list} · Ctrl+U/Ctrl++ Scroll · Esc/Ctrl+C Back`,
      `←/→ Switch task · k/j Select · Space Details · ${OWN.task} · Ctrl+U/Ctrl++ Scroll · L List · Esc/Ctrl+C Back`,
    ],
    [
      "both the arrows and k/j",
      BOTH,
      `↑↓ / k/j Select · Enter Inspect · ${OWN.list} · PgUp/PgDn Scroll · Esc/Ctrl+C Back`,
      `←/→ Switch task · ↑↓ / k/j Select · Enter Details · ${OWN.task} · PgUp/PgDn Scroll · L List · Esc/Ctrl+C Back`,
    ],
    [
      "disabled shortcuts",
      { "tui.select.up": [], "tui.select.pageUp": [], "tui.select.pageDown": [], "tui.select.cancel": [] },
      `↓ Select · Enter Inspect · ${OWN.list}`,
      `←/→ Switch task · ↓ Select · Enter Details · ${OWN.task} · L List`,
    ],
    [
      "keys taken from the view",
      { "tui.select.confirm": "l", "tui.select.cancel": ["h", "left"], "tui.select.pageDown": "tab" },
      "↑↓ Select · l Inspect · F Filter · PgUp/Tab Scroll · h/← Back",
      "→ Switch task · ↑↓ Select · l Details · P Instructions · PgUp/Tab Scroll · h/← Back",
    ],
  ])("name %s", (_what, bindings, list, task) => {
    const { press } = open(bindings);
    expect(hintsIn(press())).toBe(list);

    const confirm = new KeybindingsManager(TUI_KEYBINDINGS, bindings).getKeys("tui.select.confirm")[0]!;
    const inspected = press(confirm === "enter" ? ENTER : confirm === "space" ? " " : confirm);
    expect(hintsIn(inspected)).toBe(task);
  });

  it.each([90, 64, 50])("write the default arrows without a slash at %i columns", (width) => {
    const { press } = open({}, { width });

    expect(hintsIn(press())).toMatch(/^↑↓ Select · Enter Inspect · /);
    expect(hintsIn(press(ENTER))).toMatch(/(?:^| · )↑↓ Select · Enter Details · /);
  });

  it("name one key for each action rather than take another line", () => {
    expect(hintsIn(open({}, { width: 90 }).press())).toMatch(/^↑↓ Select · .* · Esc Back$/);
  });

  describe.each(COMPACT)("in a %s view", (_what, size) => {
    it.each<[what: string, bindings: KeybindingsConfig, pair: string]>([
      ["k/j", LETTERS, "k/j"],
      ["the arrows before k/j", BOTH, "↑↓"],
      ["k/j before the arrows", { "tui.select.up": ["k", "up"], "tui.select.down": ["j", "down"] }, "k/j"],
    ])("are few, with one key for each action, for %s", (_keys, bindings, pair) => {
      const { press } = open(bindings, size);

      expect(press()).toMatch(new RegExp(`^${pair} Select · Enter Inspect · Esc Back`, "m"));
      expect(press(ENTER)).toMatch(new RegExp(`^${pair} Select · Enter Details · Esc Back`, "m"));
    });
  });

  it("leave out the narrow ones entirely if all of their shortcuts are disabled", () => {
    const disabled = ["up", "down", "confirm", "cancel"].map((action) => [`tui.select.${action}`, []]);
    const { press } = open(Object.fromEntries(disabled), { width: 50 });

    expect(press().split("\n").at(-1)).toMatch(/^ *Read-only$/);
  });

  it.each([60, 110])("show the way back to activity while reading instructions at %i columns", (width) => {
    const { press } = open({}, { width });
    expect(press(ENTER)).toContain("P Instructions");
    const instructions = hintsIn(press("p"));
    expect(instructions).toContain("P Activity");
    expect(instructions).not.toMatch(/Select|Details|History|Instructions/);
    expect(press("p")).toContain("P Instructions");
  });

  it("do not name H next to the earlier actions if it does something else", () => {
    expect(open().press(ENTER)).toContain(" H Show 2 earlier ▾");
    expect(open({ "tui.select.cancel": "h" }).press(ENTER)).toMatch(/─ Show 2 earlier ▾/);
  });
});

describe("the configured shortcuts", () => {
  it("replace the arrows in the list and in the inspector", () => {
    const { press } = open(LETTERS);

    expect(selectedIn(press("j", "j", "k"))).toBe("#39");
    expect(selectedIn(press(KEYS.down, KEYS.up, KEYS.up))).toBe("#39");
    expect(selectedIn(press(ENTER, "k"))).toBe("5.");
    expect(selectedIn(press(KEYS.up))).toBe("5.");
    expect(selectedIn(press("j"))).toBe("6.");
  });

  it.each([["wide", {}], ...COMPACT] as const)("include both the arrows and k/j in a %s view", (_what, size) => {
    const { press } = open(BOTH, size);

    expect(["j", KEYS.down, "k", KEYS.up].map((key) => selectedIn(press(key)))).toEqual(["#39", "#38", "#39", "#40"]);
    press(ENTER);
    expect(["k", KEYS.up, "j", KEYS.down].map((key) => selectedIn(press(key)))).toEqual(["5.", "4.", "5.", "6."]);
  });

  it("replace Enter and the page keys", () => {
    const { press } = open({
      "tui.select.confirm": "space",
      "tui.select.pageUp": "ctrl+u",
      "tui.select.pageDown": "ctrl+d",
    });
    const top = press();
    expect(press(KEYS.pageDown, ENTER)).toBe(top);

    expect(press("\x04")).not.toMatch(/#40\b/);
    expect(press("\x15")).toBe(top);
    expect(press(" ")).toContain("Task 1 of 40 · #40");
    expect(press(ENTER)).not.toContain("result-5");
    expect(press(" ")).toContain("result-5");
  });

  it.each<[string, KeybindingsConfig | undefined, string]>([
    ["Escape", {}, KEYS.escape],
    ["Ctrl+C", {}, CTRL_C],
    ["Escape without a keybindings manager", undefined, KEYS.escape],
    ["Ctrl+C without a keybindings manager", undefined, CTRL_C],
    ["a replacement", { "tui.select.cancel": "q" }, "q"],
  ])("go back one level at a time with %s", (_what, bindings, back) => {
    const { press, onClose } = open(bindings);
    const list = press(KEYS.down);
    const recent = press(ENTER);
    const history = press("h");
    const details = press(ENTER);
    press("p");

    for (const level of [details, history, recent, list]) expect(press(back)).toBe(level);
    expect(onClose).not.toHaveBeenCalled();
    press(back);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("do nothing once they are disabled or replaced", () => {
    const { press, onClose } = open({ "tui.select.down": [], "tui.select.cancel": "q" });
    const list = press();

    expect(press(KEYS.down, KEYS.escape, CTRL_C)).toBe(list);
    expect(onClose).not.toHaveBeenCalled();
  });

  it("win over the view's own keys, of which the others keep working", () => {
    const { press } = open({ ...LETTERS, "tui.select.confirm": "l", "tui.select.cancel": "h" });

    expect(press("l")).toContain("Task 1 of 40");
    expect(press("l")).toContain("result-5");
    expect(press("h")).toContain("RECENT ACTIVITY");
    expect(press("p")).toContain("ORIGINAL INSTRUCTIONS");
    expect(press("h", KEYS.right)).toContain("Task 2 of 40");
    expect(press("h", "f")).toContain("[Running 40]");
    expect(press(TAB)).toContain("[Current run · 0]");
  });
});

it("come from the user's file in Pi, where Back leaves the tasks running", { timeout: 20_000 }, async () => {
  const home = await scoutHome();
  await writeFileIn(home.agentDir, "keybindings.json", JSON.stringify(LETTERS));
  const pi = await openPi(home, { size: { ...LARGE, columns: 110 } });
  const [first, second] = reviews as [string, string];
  await pi.delegate([scout(first), scout(second)]);
  const press = async (...keys: string[]) => {
    keys.forEach((key) => pi.press(key));
    await pi.settle();
    return pi.screen();
  };
  pi.command("/taskcrew");

  expect(await press()).toContain("k/j Select · Enter Inspect");
  expect(selectedIn(await press(KEYS.down))).toBe("#2");
  expect(selectedIn(await press("j"))).toBe("#1");
  expect(await press(ENTER)).toContain("Esc/Ctrl+C Back");
  expect(await press(CTRL_C)).toContain("[Current run · 2]");
  expect(await press(CTRL_C)).toContain("2 running");

  expect(pi.runs.map(({ options }) => options.signal?.aborted)).toEqual([false, false]);
  await pi.finish(first);
  await pi.finish(second);
  await pi.parentReplied();
  expect(pi.screen()).toContain(PARENT_REPLY);
});
