import { KeybindingsManager, TUI_KEYBINDINGS, type KeybindingsConfig } from "@earendil-works/pi-tui";
import { expect, it } from "vitest";
import { createInspector } from "../src/inspector.js";
import { ENTER } from "./support/activity.js";
import { KEYS, NOW, plain, taskView } from "./support/inspection.js";
import { namingTheme, styleOf } from "./support/layout.js";

const TAB = "\t";

function openList({ width = 100, bindings = {} }: { width?: number; bindings?: KeybindingsConfig } = {}) {
  const inspector = createInspector({
    now: () => NOW,
    height: 24,
    onClose: () => undefined,
    currentRun: () => ["2", "3"],
    theme: namingTheme,
    keybindings: new KeybindingsManager(TUI_KEYBINDINGS, bindings),
  });
  for (const id of ["1", "2", "3"]) {
    inspector.update(taskView({ id, title: `Check part ${id}`, status: id === "1" ? "completed" : "running" }));
  }
  inspector.openList();
  const written = (...keys: string[]) => {
    keys.forEach((key) => inspector.handleInput(key));
    return inspector.render(width).join("\n");
  };
  const press = (...keys: string[]) => plain([written(...keys)]);
  return { written, press, marked: (...keys: string[]) => press(...keys).match(/\[[^\]]+\]/g) };
}

it("marks the active tab and filter with brackets as they change", () => {
  const { marked } = openList();

  expect(marked()).toEqual(["[Current run · 2]", "[All 2]"]);
  expect(marked("f")).toEqual(["[Current run · 2]", "[Running 2]"]);
  expect(marked(TAB)).toEqual(["[Session · 3]", "[Running 2]"]);
  expect(marked("f", "f")).toEqual(["[Session · 3]", "[Completed 1]"]);
  expect(marked(TAB)).toEqual(["[Current run · 2]", "[Completed 0]"]);
});

it("has the marked tab and filter in bold on a background, unlike the others", () => {
  const list = openList().written("f");

  for (const label of ["[Current run · 2]", "[Running 2]"]) {
    expect(styleOf(label, list)).toEqual({ bold: true, color: "text", background: "selectedBg" });
  }
  for (const label of ["Session · 3", "All 2"]) expect(styleOf(label, list)).toEqual({ bold: false, color: "muted" });
});

it("keeps the tabs at the right edge and the filters in place when others are marked", () => {
  const { press } = openList();
  const rowsWith = (list: string, text: string) => list.split("\n").find((row) => row.includes(text))!;

  const run = press();
  expect(rowsWith(run, "TASKCREW")).toMatch(/ \[Current run · 2\] Session · 3$/);
  const filtered = press("f");
  expect(rowsWith(filtered, "Running 2").indexOf("Running")).toBe(rowsWith(run, "Running 2").indexOf("Running"));
  expect(rowsWith(press(TAB), "TASKCREW")).toMatch(/ Current run · 2 \[Session · 3\]$/);
});

it("marks them in a narrow list too, where the selected task keeps its chevron", () => {
  const { marked, press } = openList({ width: 40 });

  expect(marked("f")).toEqual(["[Current run · 2]", "[Running 2]"]);
  expect(press(KEYS.down)).toMatch(/^› #2 /m);
});

it.each<[what: string, bindings: KeybindingsConfig, hint: string]>([
  ["a second key for one direction only", { "tui.select.up": ["up", "k"] }, "↑↓ / k Select"],
  ["arrows with a modifier", { "tui.select.up": "ctrl+up", "tui.select.down": "ctrl+down" }, "Ctrl+↑/Ctrl+↓ Select"],
  [
    "two pairs of keys for paging",
    { "tui.select.pageUp": ["pageUp", "ctrl+u"], "tui.select.pageDown": ["pageDown", "ctrl+d"] },
    "PgUp/PgDn / Ctrl+U/Ctrl+D Scroll",
  ],
])("names %s in the hints of the list and the inspector", (_what, bindings, hint) => {
  const { press } = openList({ width: 110, bindings });
  const hints = (...keys: string[]) => press(...keys).split(/\n| · /);

  expect(hints()).toContain(hint);
  expect(hints(ENTER)).toContain(hint);
});
