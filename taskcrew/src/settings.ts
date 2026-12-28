import { homedir } from "node:os";
import { sep } from "node:path";
import {
  CURSOR_MARKER,
  Input,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type KeybindingsManager,
} from "@earendil-works/pi-tui";
import { readConfig, saveConfig, settingsFile, UntrustedSettings, type SettingsChange } from "./config.js";
import { brand, capitalize, cutText, nameKey, padText, printable, rule, spread, type Colors } from "./renderer.js";
import { BOARD_LIMITS, BOARD_MODES, BOARD_ORDERS, type SubagentConfig } from "./types.js";

interface Setting {
  label: string;
  help: string;
  shown(config: SubagentConfig): string;
  /** Goes on to the next choice. A setting without choices is a number. */
  next?(config: SubagentConfig): SettingsChange;
  set?(value: number): SettingsChange;
}

function choice<Value>(
  label: string,
  choices: readonly Value[],
  nameOf: (value: Value) => string,
  read: (config: SubagentConfig) => Value,
  change: (value: Value) => SettingsChange,
  help: string,
): Setting {
  const next = (config: SubagentConfig) => choices[(choices.indexOf(read(config)) + 1) % choices.length]!;
  return { label, help, shown: (config) => nameOf(read(config)), next: (config) => change(next(config)) };
}

const SECTIONS: { name: string; settings: Setting[] }[] = [
  {
    name: "LIVE BOARD",
    settings: [
      choice(
        "Board mode",
        BOARD_MODES,
        capitalize,
        ({ board }) => board.mode,
        (mode) => ({ board: { mode } }),
        "Compact shows running, queued and failed tasks. Full includes completed and cancelled tasks.",
      ),
      choice(
        "Visible tasks",
        BOARD_LIMITS,
        (limit) => capitalize(String(limit)),
        ({ board }) => board.maxTasks,
        (maxTasks) => ({ board: { maxTasks } }),
        "Auto fits the terminal height. Choose Auto, 3, 5, 8 or 10 rows. Counts include all tasks.",
      ),
      choice(
        "Show first",
        BOARD_ORDERS,
        (order) => (order === "active" ? "Active and failed first" : "Newest first"),
        ({ board }) => board.order,
        (order) => ({ board: { order } }),
        "Choose which tasks stay visible when the board fills up. The task list always shows newest first.",
      ),
    ],
  },
  {
    name: "EXECUTION",
    settings: [
      {
        label: "Max concurrency",
        help: "Maximum tasks running at once. Raising it fills open slots. Lowering it never stops running tasks.",
        shown: ({ maxConcurrency }) => `${maxConcurrency}`,
        set: (maxConcurrency) => ({ maxConcurrency }),
      },
      {
        label: "Max batch size",
        help: "Maximum tasks in one delegation. This does not change how many can run at once.",
        shown: ({ maxBatchSize }) => `${maxBatchSize}`,
        set: (maxBatchSize) => ({ maxBatchSize }),
      },
    ],
  },
  {
    name: "HISTORY",
    settings: [
      choice(
        "Save child sessions",
        [false, true],
        (enabled) => (enabled ? "On" : "Off"),
        ({ history }) => history.enabled,
        (enabled) => ({ history: { enabled } }),
        "Save new child sessions locally for later inspection. Files may contain private tool inputs and results.",
      ),
      {
        label: "Retention (days)",
        help: "At startup, remove expired inactive sessions. Turning off saving does not turn off cleanup.",
        shown: ({ history }) => `${history.retentionDays}`,
        set: (retentionDays) => ({ history: { retentionDays } }),
      },
    ],
  },
];
const SETTINGS = SECTIONS.flatMap(({ settings }) => settings);

const EDIT_HELP = "Enter a positive whole number.";
const INVALID_NUMBER = `${EDIT_HELP} Nothing was saved.`;
/** The widths of the marker and the label. The narrow ones leave more room for the values. */
const WIDE_COLUMNS = [3, 26] as const;
const NARROW_COLUMNS = [2, 20] as const;
const WIDEST_VALUE = 23;
const FIELD_WIDTH = 12;

type SelectAction = "tui.select.up" | "tui.select.down" | "tui.select.confirm" | "tui.select.cancel";
type Hint = [use: string, action: SelectAction];

/** The footer is at the bottom of the view, however much room the body leaves above it. */
interface Layout {
  body: string[];
  footer: string[];
}

export interface SettingsOptions {
  agentDir: string;
  height(): number;
  theme: Colors;
  keybindings: KeybindingsManager;
  /** Called with all settings after each change. */
  onSaved(config: SubagentConfig): Promise<void>;
  /** Called when there is more to draw, because the file has been read or written. */
  onChange(): void;
  onClose(): void;
  /** Called with the reason if a change turns out not to be saved once the user has left. */
  onLateRefusal(reason: string): void;
}

function shortPath(path: string): string {
  const home = homedir() + sep;
  return path.startsWith(home) ? `~${sep}${path.slice(home.length)}` : path;
}

export function openSettings({
  agentDir,
  height,
  theme,
  keybindings,
  onSaved,
  onChange,
  onClose,
  onLateRefusal,
}: SettingsOptions) {
  let config: SubagentConfig | undefined;
  let selected = 0;
  let field: Input | undefined;
  /** The numbers that the user has confirmed, until they are saved or refused. */
  const unsavedNumbers = new Map<Setting, number>();
  let error = "";
  let isSaved = false;
  let isClosed = false;

  const [cancelKey] = keybindings.getKeys("tui.select.cancel");
  const editHelp = EDIT_HELP + (cancelKey ? ` ${nameKey(cancelKey)} keeps the previous value.` : "");
  const helpTexts = [...SETTINGS.map(({ help }) => help), editHelp, `✗ ${INVALID_NUMBER}`];

  const accent = (text: string) => theme.fg("accent", text);
  const muted = (text: string) => theme.fg("muted", text);
  const strong = (text: string) => theme.bold(theme.fg("text", text));

  const fail = (reason: unknown) => {
    error = printable((reason as Error).message);
  };
  /** One change after the other, so that none is lost and each choice follows the one before it. */
  let pending = readConfig({ agentDir })
    .then((loaded) => void (config = loaded), fail)
    .then(onChange);

  function save(changeOf: (config: SubagentConfig) => SettingsChange) {
    pending = pending
      .then(async () => {
        const { problem } = config!.history;
        config = await saveConfig({ agentDir, change: changeOf(config!), problem });
        await onSaved(config);
        isSaved = true;
      })
      .catch((reason: unknown) => {
        if (reason instanceof UntrustedSettings) {
          config = { ...config!, history: { problem: reason.message, ...config!.history } };
        }
        fail(reason);
        if (isClosed) onLateRefusal(error);
      })
      .then(onChange);
  }

  function submit(text: string, setting: Setting) {
    const value = Number(text);
    if (!/^\s*\d+\s*$/.test(text) || value < 1 || !Number.isSafeInteger(value)) {
      error = INVALID_NUMBER;
      return;
    }
    field = undefined;
    error = "";
    unsavedNumbers.set(setting, value);
    save(() => setting.set!(value));
    pending = pending.then(() => {
      if (unsavedNumbers.get(setting) === value) unsavedNumbers.delete(setting);
    });
  }

  function drawHints(hints: Hint[], width: number): string {
    const draw = (shown: Hint[], isBrief: boolean) =>
      shown.flatMap(([use, action]) => {
        const keys = keybindings.getKeys(action).slice(0, isBrief ? 1 : undefined);
        return keys.length > 0 ? [`${theme.bold(accent(keys.map(nameKey).join("/")))} ${muted(use)}`] : [];
      });
    const [back] = hints.slice(-1);
    const others = hints.slice(0, -1);
    const right = (isBrief: boolean) => draw([back!], isBrief).join("");
    return (
      spread(draw(others, false).join("   "), right(false), width) ??
      spread(draw(others, true).join("  "), right(true), width) ??
      spread(draw(others.slice(-1), true).join(""), right(true), width) ??
      right(true)
    );
  }

  function drawHeader(width: number): string {
    const name = `${brand(theme)}  ${strong("Settings")}`;
    const file = muted(printable(shortPath(settingsFile(agentDir))));
    if (!isSaved) return spread(name, file, width) ?? name;
    const notice = theme.fg("success", "✓ Saved");
    const [nameWidth, noticeWidth, fileWidth] = [name, notice, file].map(visibleWidth) as [number, number, number];
    const middle = spread(name, notice, Math.ceil((width + nameWidth + noticeWidth - fileWidth) / 2));
    return (middle && spread(middle, file, width)) ?? spread(name, notice, width) ?? notice;
  }

  function drawSetting(setting: Setting, shown: SubagentConfig, width: number): string {
    const isSelected = setting === SETTINGS[selected];
    const isWide = width >= WIDE_COLUMNS[0] + WIDE_COLUMNS[1] + WIDEST_VALUE;
    const [markerWidth, labelWidth] = isWide ? WIDE_COLUMNS : NARROW_COLUMNS;
    const label = padText(setting.label, labelWidth);
    const room = Math.max(0, width - markerWidth - labelWidth);
    const value =
      field && isSelected
        ? `${accent("[")}${strong(field.render(Math.max(1, Math.min(FIELD_WIDTH, room) - 2)).join(""))}${accent("]")}`
        : theme.bold(accent(cutText(setting.shown(shown), room)));
    const marker = padText(isSelected ? accent("❯") : "", markerWidth);
    const row = padText(marker + (isSelected ? strong(label) : theme.fg("text", label)) + value, width);
    return isSelected ? theme.bg("selectedBg", row) : row;
  }

  /** The help keeps the height of the longest text, so that nothing moves with the selection. */
  function drawHelp(width: number): string[] {
    const wrap = (text: string) => wrapTextWithAnsi(text, width);
    const reserved = Math.max(...helpTexts.map((text) => wrap(text).length));
    const lines = error
      ? wrap(`✗ ${error}`).map((line) => theme.fg("error", line))
      : wrap(field ? editHelp : SETTINGS[selected]!.help).map(muted);
    return [...lines, ...Array<string>(Math.max(0, reserved - lines.length)).fill("")];
  }

  function layoutSettings(shown: SubagentConfig, width: number, rows: number): Layout {
    const header = drawHeader(width);
    const help = drawHelp(width);
    const edits = !SETTINGS[selected]!.next;
    const hints: Hint[] = field
      ? [
          ["Save", "tui.select.confirm"],
          ["Cancel", "tui.select.cancel"],
        ]
      : [
          ["Up", "tui.select.up"],
          ["Down", "tui.select.down"],
          [edits ? "Edit" : "Change", "tui.select.confirm"],
          ["Back", "tui.select.cancel"],
        ];
    const footer = [rule(width, theme), drawHints(hints, width)];

    const full = [[""], []].map((gap) => [
      header,
      rule(width, theme),
      ...SECTIONS.flatMap(({ name, settings }) => [
        ...gap,
        `${theme.bold(accent(name))} ${rule(Math.max(0, width - name.length - 1), theme)}`,
        ...settings.map((setting) => drawSetting(setting, shown, width)),
      ]),
      ...gap,
      ...help,
    ]);
    const body = full.find((lines) => lines.length + footer.length <= rows);
    if (body) return { body, footer };

    // The selected setting and the keys stay in sight, however low the terminal is.
    const visible = Math.min(SETTINGS.length, Math.max(1, rows - 2 - help.length));
    const top = Math.max(0, selected - visible + 1);
    return {
      body: [
        header,
        ...SETTINGS.slice(top, top + visible).map((setting) => drawSetting(setting, shown, width)),
        ...help.slice(0, Math.max(0, rows - 2 - visible)),
      ],
      footer: footer.slice(-1),
    };
  }

  /** Without settings to show, because the file is still being read or is invalid. */
  function layoutNotice(width: number, rows: number): Layout {
    const text = error
      ? [
          ...wrapTextWithAnsi(`✗ ${error}`, width).map((line) => theme.fg("error", line)),
          ...wrapTextWithAnsi("Correct the file, then open the settings again.", width).map(muted),
        ]
      : [muted("Reading the settings…")];
    const body = [drawHeader(width), rule(width, theme), ...text];
    const footer = [rule(width, theme), drawHints([["Back", "tui.select.cancel"]], width)];
    if (body.length + footer.length <= rows) return { body, footer };
    return { body: text.slice(0, Math.max(0, rows - 1)), footer: footer.slice(-1) };
  }

  return {
    render(width: number): string[] {
      const rows = height();
      const { body, footer } = config ? layoutSettings(config, width, rows) : layoutNotice(width, rows);
      const padding = Array<string>(Math.max(0, rows - body.length - footer.length)).fill("");
      const lines = [...body, ...padding, ...footer].slice(-rows);
      // Fullscreen clips around the marker if other components leave less room, so it keeps the keys in sight.
      const marked = field ? lines : [...lines.slice(0, -1), lines.at(-1)! + CURSOR_MARKER];
      return marked.map((line) => truncateToWidth(line, width, ""));
    },

    handleInput(data: string): void {
      const matches = (action: SelectAction) => keybindings.matches(data, action);
      if (matches("tui.select.cancel")) {
        if (!field) {
          isClosed = true;
          return onClose();
        }
        field = undefined;
        error = "";
        return;
      }
      if (!config) return;
      const setting = SETTINGS[selected]!;
      if (field) {
        if (matches("tui.select.confirm")) submit(field.getValue(), setting);
        else field.handleInput(data);
        return;
      }
      const step = matches("tui.select.up") ? -1 : matches("tui.select.down") ? 1 : 0;
      const isConfirmed = matches("tui.select.confirm");
      if (step === 0 && !isConfirmed) return;
      isSaved = false;
      error = "";
      selected = Math.min(SETTINGS.length - 1, Math.max(0, selected + step));
      if (!isConfirmed) return;
      if (setting.next) return save(setting.next);
      field = new Input({ prompt: "" });
      field.focused = true;
      field.setValue(`${unsavedNumbers.get(setting) ?? setting.shown(config)}`);
    },
  };
}
