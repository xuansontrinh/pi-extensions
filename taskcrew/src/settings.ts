import { basename } from "node:path";
import {
  CURSOR_MARKER,
  Input,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type KeybindingsManager,
} from "@earendil-works/pi-tui";
import {
  readConfig,
  saveConfig,
  settingsFile,
  UntrustedSettings,
  type SettingsChange,
  type SettingsSource,
} from "./config.js";
import {
  brand,
  capitalize,
  cutText,
  nameKey,
  padText,
  printable,
  rule,
  shortPath,
  spread,
  type Colors,
} from "./renderer.js";
import {
  BACKGROUND_SHORTCUTS,
  BOARD_LIMITS,
  BOARD_MODES,
  BOARD_ORDERS,
  SUBAGENT_EXECUTIONS,
  type SubagentConfig,
} from "./types.js";

interface Setting {
  label: string;
  help: string;
  shown(config: SubagentConfig): string;
  /** Goes on to the next choice. A setting without choices is a number. */
  next?(config: SubagentConfig): SettingsChange;
  choices?(config: SubagentConfig): { label: string; selected: boolean; change?: SettingsChange }[];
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

const delayLabels = new Map<number | "off", string>([
  ["off", "Off"],
  [30, "30 seconds"],
  [60, "1 minute"],
  [120, "2 minutes"],
  [300, "5 minutes"],
]);
const delayName = (seconds: number | "off") =>
  delayLabels.get(seconds) ?? `${seconds} ${seconds === 1 ? "second" : "seconds"}`;

const managed: Setting = {
  label: "Managed commands",
  help: "Off by default. Enable once to run local commands without a TaskCrew prompt each time. Switching Off does not stop running tasks.",
  shown: ({ commands }) => (commands.enabled ? "On" : "Off"),
  choices: ({ commands }) =>
    [false, true].map((enabled) => ({
      label: enabled ? "On" : "Off",
      selected: enabled === commands.enabled,
      change: { commands: { enabled } },
    })),
};

const delay: Setting = {
  label: "Auto-background commands",
  help: "Move new commands after this much execution time. The original timeout still applies.",
  shown: ({ commands }) => delayName(commands.autoBackgroundSeconds),
  choices: ({ commands: { autoBackgroundSeconds: current } }) => [
    ...[...delayLabels].map(([autoBackgroundSeconds, label]) => ({
      label,
      selected: autoBackgroundSeconds === current,
      change: { commands: { autoBackgroundSeconds } },
    })),
    { label: "Custom…", selected: !delayLabels.has(current) },
  ],
  set: (autoBackgroundSeconds) => ({ commands: { autoBackgroundSeconds } }),
};

const shortcut: Setting = {
  label: "Background shortcut",
  help: "Move eligible foreground tasks without restarting them. The task list also works without a shortcut.",
  shown: ({ backgroundShortcut }) => nameKey(backgroundShortcut),
  choices: (config) =>
    BACKGROUND_SHORTCUTS.map((backgroundShortcut) => ({
      label: nameKey(backgroundShortcut),
      selected: config.backgroundShortcut === backgroundShortcut,
      change: { backgroundShortcut },
    })),
};

const crewExecution: Setting = {
  label: "Crew member execution",
  help: "Choose how new crew members start, regardless of the agent’s request. You can still move foreground tasks to the background.",
  shown: ({ subagentExecution }) => capitalize(subagentExecution),
  choices: (config) =>
    SUBAGENT_EXECUTIONS.map((subagentExecution) => ({
      label: capitalize(subagentExecution),
      selected: subagentExecution === config.subagentExecution,
      change: { subagentExecution },
    })),
};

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
        label: "Max concurrent crew members",
        help: "Only crew members use these slots. Raising this limit starts queued work. Lowering it never stops running tasks.",
        shown: ({ maxConcurrency }) => `${maxConcurrency}`,
        set: (maxConcurrency) => ({ maxConcurrency }),
      },
      {
        label: "Max batch size",
        help: "Maximum crew members in a single request. Larger batches are rejected before any task starts.",
        shown: ({ maxBatchSize }) => `${maxBatchSize}`,
        set: (maxBatchSize) => ({ maxBatchSize }),
      },
      crewExecution,
      managed,
      delay,
      shortcut,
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
const WIDE_COLUMNS = [3, 33] as const;
const NARROW_COLUMNS = [2, 31] as const;
const WIDEST_VALUE = 25;
const FIELD_WIDTH = 12;

type SelectAction = "tui.select.up" | "tui.select.down" | "tui.select.confirm" | "tui.select.cancel";
type Hint = [use: string, action: SelectAction];

/** The footer is at the bottom of the view, however much room the body leaves above it. */
interface Layout {
  body: string[];
  footer: string[];
}

export interface SettingsOptions extends SettingsSource {
  height(): number;
  width(): number;
  onConsent?(open: boolean): void;
  theme: Colors;
  keybindings: KeybindingsManager;
  /** Called with all settings after each change. */
  onSaved(config: SubagentConfig): Promise<void>;
  unavailableReason?(config: SubagentConfig, checkingConsent?: boolean): string | undefined;
  shortcutConflict?(config: SubagentConfig): boolean;
  /** Called when there is more to draw, because the file has been read or written. */
  onChange(): void;
  onClose(): void;
  /** Called with the reason if a change turns out not to be saved once the user has left. */
  onLateRefusal(reason: string): void;
}

export function openSettings({
  agentDir,
  height,
  width: terminalWidth,
  onConsent,
  theme,
  keybindings,
  onSaved,
  onUntrusted,
  unavailableReason,
  shortcutConflict,
  onChange,
  onClose,
  onLateRefusal,
}: SettingsOptions) {
  let config: SubagentConfig | undefined;
  let selected = 0;
  let field: Input | undefined;
  let option: number | undefined;
  let consent: number | undefined;
  let consentRows = 0;
  let consentWidth = 0;
  let reason: string | undefined;
  const delayInactive = () => !config?.commands.enabled || reason !== undefined;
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
  let pending = readConfig({ agentDir, onUntrusted })
    .then((loaded) => {
      config = loaded;
      reason = unavailableReason?.(config);
    }, fail)
    .then(onChange);

  function save(changeOf: (config: SubagentConfig) => SettingsChange) {
    pending = pending
      .then(async () => {
        const { problem } = config!.history;
        config = await saveConfig({ agentDir, change: changeOf(config!), problem });
        await onSaved(config);
        reason = unavailableReason?.(config);
        isSaved = true;
      })
      .catch((failure: unknown) => {
        if (failure instanceof UntrustedSettings) {
          config = { ...config!, history: { problem: failure.message, ...config!.history } };
          onUntrusted?.(failure.message);
          reason = unavailableReason?.(config);
        }
        fail(failure);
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
    const path = settingsFile(agentDir);
    const file = muted(printable(shortPath(path)));
    if (!isSaved) return spread(name, file, width) ?? spread(name, muted(basename(path)), width) ?? name;
    const notice = theme.fg("success", "✓ Saved");
    const [nameWidth, noticeWidth, fileWidth] = [name, notice, file].map(visibleWidth) as [number, number, number];
    const middle = spread(name, notice, Math.ceil((width + nameWidth + noticeWidth - fileWidth) / 2));
    return (middle && spread(middle, file, width)) ?? spread(name, notice, width) ?? notice;
  }

  function drawSetting(setting: Setting, shown: SubagentConfig, width: number): string {
    const isSelected = setting === SETTINGS[selected];
    const isWide = width >= WIDE_COLUMNS[0] + WIDE_COLUMNS[1] + WIDEST_VALUE;
    const [markerWidth, labelWidth] = isWide ? WIDE_COLUMNS : NARROW_COLUMNS;
    const label = padText(cutText(setting.label, labelWidth - 1), labelWidth);
    const room = Math.max(0, width - markerWidth - labelWidth);
    const inactive = setting === delay && delayInactive();
    const unavailable = setting === managed && shown.commands.enabled && !!reason;
    const suffix = inactive
      ? muted(" · Inactive")
      : unavailable
        ? theme.fg("warning", " · Unavailable")
        : setting.choices
          ? muted(" ▾")
          : "";
    const shownValue = cutText(setting.shown(shown), room - visibleWidth(suffix));
    const value =
      field && isSelected
        ? `${setting === delay ? "Seconds " : ""}${accent("[")}${strong(field.render(Math.max(1, Math.min(FIELD_WIDTH, room) - 2)).join(""))}${accent("]")}`
        : (inactive ? muted(shownValue) : theme.bold(accent(shownValue))) + suffix;
    const marker = padText(isSelected ? accent("❯") : "", markerWidth);
    const row = padText(marker + (isSelected ? strong(label) : theme.fg("text", label)) + value, width);
    return isSelected ? theme.bg("selectedBg", row) : row;
  }

  /** The help keeps the height of the longest text, so that nothing moves with the selection. */
  function drawHelp(width: number): string[] {
    const wrap = (text: string) => {
      if (text !== crewExecution.help) return wrapTextWithAnsi(text, width);
      return text
        .split(/(?<=\.) /)
        .flatMap((sentence) => (visibleWidth(sentence) > width ? sentence.split(/(?<=,) /) : [sentence]))
        .flatMap((line) => wrapTextWithAnsi(line, width));
    };
    const reserved = Math.max(...helpTexts.map((text) => wrap(text).length));
    const setting = SETTINGS[selected]!;
    const unavailable = (setting === delay || setting === managed) && reason;
    const text = field
      ? editHelp
      : unavailable ||
        (setting === delay && delayInactive()
          ? "Enable Managed commands to change this delay. Your saved value is preserved."
          : setting === shortcut && config && shortcutConflict?.(config)
            ? "Pi already uses this shortcut. Pi keeps its binding. Choose another or use /taskcrew."
            : setting.help);
    const lines = error
      ? wrap(`✗ ${error}`).map((line) => theme.fg("error", line))
      : wrap(text).map(unavailable ? (line) => theme.fg("warning", line) : muted);
    return [...lines, ...Array<string>(Math.max(0, reserved - lines.length)).fill("")];
  }

  function choiceRow(label: string, current: boolean, width: number, prefix = ""): string {
    const row = padText(prefix + (current ? accent("› ") : "  ") + label, width);
    return current ? theme.bg("selectedBg", row) : row;
  }

  function layoutConsent(shown: SubagentConfig, width: number, rows: number): Layout {
    const warnings = [
      ...wrapTextWithAnsi("Enable managed commands?", width).map(strong),
      "",
      ...wrapTextWithAnsi(
        "In compatible sessions, TaskCrew can run local commands without asking you to approve each one.",
        width,
      ),
      "",
      ...wrapTextWithAnsi("Rules that protect only Pi’s Bash tool may not apply.", width).map((line) =>
        theme.fg("warning", line),
      ),
    ];
    const note = unavailableReason?.({ ...shown, commands: { ...shown.commands, enabled: true } }, true)
      ? wrapTextWithAnsi("Unavailable here. This setting will apply in compatible sessions.", width).map(muted)
      : [];
    const choices = [choiceRow("Cancel", consent === 0, width), choiceRow("Enable", consent === 1, width)];
    const footer = [
      rule(width, theme),
      drawHints(
        [
          ["Up", "tui.select.up"],
          ["Down", "tui.select.down"],
          ["Choose", "tui.select.confirm"],
          ["Cancel", "tui.select.cancel"],
        ],
        width,
      ),
    ];
    const body = [
      drawHeader(width),
      rule(width, theme),
      "",
      ...warnings,
      "",
      ...note,
      ...(note.length ? [""] : []),
      ...choices,
    ];
    const compact = warnings.filter(Boolean);
    const required = compact.length + choices.length;
    if (required > rows || choices.some((line) => visibleWidth(line) > width)) {
      consentRows = 0;
      consent = 0;
      return { body: [muted("Resize to enable managed commands.")], footer: [] };
    }
    consentRows = rows;
    consentWidth = width;
    if (body.length + footer.length <= rows) return { body, footer };
    if (required + note.length <= rows) compact.push(...note);
    compact.push(...choices);
    return { body: compact, footer: footer.slice(Math.max(0, compact.length + footer.length - rows)) };
  }

  function layoutSettings(shown: SubagentConfig, width: number, rows: number): Layout {
    const header = drawHeader(width);
    const help = drawHelp(width);
    const setting = SETTINGS[selected]!;
    const active = setting !== delay || !delayInactive();
    const edits = !setting.next && !setting.choices;
    const draw = (entry: Setting) => [
      drawSetting(entry, shown, width),
      ...(option !== undefined && entry === setting
        ? (entry.choices?.(shown) ?? []).map(({ label, selected }, index) =>
            choiceRow(label + (selected ? theme.fg("success", " ✓") : ""), option === index, width, "    "),
          )
        : []),
    ];
    const hints: Hint[] = field
      ? [
          ["Save", "tui.select.confirm"],
          ["Cancel", "tui.select.cancel"],
        ]
      : [
          ["Up", "tui.select.up"],
          ["Down", "tui.select.down"],
          ...(active
            ? [[option !== undefined ? "Choose" : edits ? "Edit" : "Change", "tui.select.confirm"] as Hint]
            : []),
          [option !== undefined ? "Cancel" : "Back", "tui.select.cancel"],
        ];
    const footer = [rule(width, theme), drawHints(hints, width)];

    const full = [[""], []].map((gap) => [
      header,
      rule(width, theme),
      ...SECTIONS.flatMap(({ name, settings }) => [
        ...gap,
        `${theme.bold(accent(name))} ${rule(Math.max(0, width - name.length - 1), theme)}`,
        ...settings.flatMap(draw),
      ]),
      ...gap,
      ...help,
    ]);
    const body = full.find((lines) => lines.length + footer.length <= rows);
    if (body) return { body, footer };

    // The selected setting and the keys stay in sight, however low the terminal is.
    if (option !== undefined) {
      const entries = draw(setting);
      const room = Math.max(1, rows - 3);
      const first = Math.max(0, option + 2 - room);
      return { body: [header, ...entries.slice(first, first + room)], footer };
    }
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
    ready: pending,
    render(width: number): string[] {
      const rows = height();
      const { body, footer } = config
        ? consent === undefined
          ? layoutSettings(config, width, rows)
          : layoutConsent(config, width, rows)
        : layoutNotice(width, rows);
      const padding = Array<string>(Math.max(0, rows - body.length - footer.length)).fill("");
      const lines = [...body, ...padding, ...footer].slice(-rows);
      // Fullscreen clips around the marker if other components leave less room, so it keeps the keys in sight.
      const marked = field ? lines : [...lines.slice(0, -1), lines.at(-1)! + CURSOR_MARKER];
      return marked.map((line) => truncateToWidth(line, width, ""));
    },

    handleInput(data: string): void {
      const matches = (action: SelectAction) => keybindings.matches(data, action);
      if (matches("tui.select.cancel")) {
        if (consent !== undefined || option !== undefined) {
          if (consent !== undefined) onConsent?.(false);
          consent = option = undefined;
          return;
        }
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
      if (consent !== undefined) {
        if (!consentRows || height() < consentRows || terminalWidth() < consentWidth) return;
        if (!isConfirmed) consent = Math.min(1, Math.max(0, consent + step));
        else {
          const enable = consent === 1;
          consent = undefined;
          onConsent?.(false);
          if (enable) save(() => ({ commands: { enabled: true } }));
        }
        return;
      }
      if (option !== undefined) {
        const choices = setting.choices!(config);
        if (!isConfirmed) {
          option = Math.min(choices.length - 1, Math.max(0, option + step));
          return;
        }
        const { change, selected } = choices[option]!;
        option = undefined;
        if (change) {
          if (!selected) {
            if (change.commands?.enabled === true) {
              consent = 0;
              consentRows = 0;
              onConsent?.(true);
            } else save(() => change);
          }
          return;
        }
      } else {
        isSaved = false;
        error = "";
        selected = Math.min(SETTINGS.length - 1, Math.max(0, selected + step));
        if (!isConfirmed || (setting === delay && delayInactive())) return;
        if (setting.next) return save(setting.next);
        if (setting.choices) {
          option = Math.max(
            0,
            setting.choices(config).findIndex(({ selected }) => selected),
          );
          return;
        }
      }
      field = new Input({ prompt: "" });
      field.focused = true;
      const existing = setting === delay ? config.commands.autoBackgroundSeconds : setting.shown(config);
      field.setValue(String(unsavedNumbers.get(setting) ?? (existing === "off" ? "" : existing)));
    },
  };
}
