import { chmod, realpath, rename, symlink } from "node:fs/promises";
import { join } from "node:path";
import { KeybindingsManager, TUI_KEYBINDINGS, type KeybindingsConfig } from "@earendil-works/pi-tui";
import { expect, onTestFinished, vi } from "vitest";
import { NO_COLORS } from "../../src/renderer.js";
import { openSettings } from "../../src/settings.js";
import type { SubagentConfig } from "../../src/types.js";
import { plain } from "./inspection.js";
import { patient } from "./readiness.js";
import { makeTempDir, writeFileIn } from "./temp-dir.js";

/** Text is written as it is, because it need not be valid JSON. */
export const writeSettings = (agentDir: string, settings: object | string): Promise<string> =>
  writeFileIn(agentDir, "taskcrew/settings.json", typeof settings === "string" ? settings : JSON.stringify(settings));

/** An agent directory with nothing but the settings. */
export async function settingsHome(settings: object | string) {
  const agentDir = await makeTempDir();
  return { agentDir, file: await writeSettings(agentDir, settings) };
}

interface PanelOptions {
  height?: number;
  width?: number;
  theme?: Parameters<typeof openSettings>[0]["theme"];
  bindings?: KeybindingsConfig;
  unavailable?: string;
}

export function openPanel(
  agentDir: string,
  { height = 30, width = 100, theme = NO_COLORS, bindings = {}, unavailable }: PanelOptions = {},
) {
  const saved: SubagentConfig[] = [];
  const onClose = vi.fn();
  const panel = openSettings({
    agentDir,
    height: () => height,
    width: () => width,
    theme,
    keybindings: new KeybindingsManager(TUI_KEYBINDINGS, bindings),
    onSaved: async (config) => void saved.push(config),
    unavailableReason: () => unavailable,
    onChange: () => undefined,
    onClose,
    onLateRefusal: () => undefined,
  });
  const renderedRows = () => panel.render(width);
  const screen = () => plain(renderedRows());
  return {
    saved,
    onClose,
    renderedRows,
    rows: () => screen().split("\n"),
    resize: (columns: number) => (width = columns),
    screen,
    press: (...keys: string[]) => keys.forEach((key) => panel.handleInput(key)),
    loaded: () => vi.waitFor(() => expect(screen()).toContain("❯"), patient),
  };
}

export const SETTINGS_ROW =
  /^([❯ ]) +(Board mode|Visible tasks|Show first|Max concurrent crew members|Max batch size|Crew member execution|Managed commands|Auto-background commands|Background shortcut|Save child sessions|Retention \(days\)) +(\S.*)$/;

export const rowsIn = (pi: { screen(): string }) =>
  pi
    .screen()
    .split("\n")
    .flatMap((line) => {
      const [, marker, label, value] = SETTINGS_ROW.exec(line) ?? [];
      if (!label || !value) return [];
      return [{ label, value, columns: [line.indexOf(label), line.length - value.length], isSelected: marker === "❯" }];
    });

export const selectedIn = (pi: { screen(): string }) =>
  rowsIn(pi)
    .filter(({ isSelected }) => isSelected)
    .map(({ label }) => label);
export const waitForSettingsSelection = (pi: { screen(): string }) =>
  vi.waitFor(() => expect(selectedIn(pi), "the selected setting").toHaveLength(1), patient);

export const settingsLockPath = async (file: string): Promise<string> => `${await realpath(file)}.lock`;

/** Moves the settings to a directory that others may read, as in a dotfiles repository, and links to them. */
export async function linkSettings(file: string): Promise<string> {
  const directory = await makeTempDir();
  await chmod(directory, 0o755);
  const target = join(directory, "settings.json");
  await rename(file, target);
  await symlink(target, file);
  return target;
}

/** Root can open every directory, and `chmod` does not take this access away on Windows. */
export const canDenyAccess = process.platform !== "win32" && process.getuid!() !== 0;

/** Takes the user's own access away until the test finishes, because the directory could not be removed without it. */
export async function denyAccess(directory: string): Promise<void> {
  await chmod(directory, 0o000);
  onTestFinished(() => chmod(directory, 0o700));
}
