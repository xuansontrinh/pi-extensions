import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { lstat, readFile, realpath, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isRecord } from "./events.js";
import { ownDirectory, secureDirectory, stageReplacement, verifySettings } from "./history.js";
import { errorCode } from "./process-ownership.js";
import {
  BACKGROUND_SHORTCUTS,
  BOARD_LIMITS,
  BOARD_MODES,
  BOARD_ORDERS,
  SUBAGENT_EXECUTIONS,
  type SubagentConfig,
} from "./types.js";

export const DEFAULT_CONFIG: SubagentConfig = {
  maxConcurrency: 4,
  maxBatchSize: 8,
  subagentExecution: "background",
  history: { enabled: false, retentionDays: 14 },
  board: { mode: "compact", maxTasks: "auto", order: "active" },
  commands: { enabled: false, autoBackgroundSeconds: "off" },
  backgroundShortcut: "alt+down",
};

/** Only the settings to change, also within a group. */
export type SettingsChange = { [Key in keyof SubagentConfig]?: Partial<SubagentConfig[Key]> };

export const settingsFile = (agentDir: string) => join(ownDirectory(agentDir), "settings.json");

/** Something else takes the place of the file or its directory, or the directory cannot be opened. */
class ObstructedSettings extends Error {}

const unlessMissing = (error: unknown) => {
  if (errorCode(error) !== "ENOENT") throw error;
  return undefined;
};

async function hasSettings(filePath: string): Promise<boolean> {
  const directory = dirname(filePath);
  try {
    const stats = await stat(directory).catch(unlessMissing);
    if (stats && !stats.isDirectory()) throw new Error(`${directory} is not a directory, so no settings apply`);
    return (await lstat(filePath).catch(unlessMissing)) !== undefined;
  } catch (cause) {
    throw new ObstructedSettings((cause as Error).message, { cause });
  }
}

/** Reading a pipe or device might never end. */
async function refuseSpecialFile(filePath: string): Promise<void> {
  if ((await stat(filePath)).isFile()) return;
  throw new ObstructedSettings(`${filePath} is not a regular file, so none of its settings apply`);
}

function parseSettings(filePath: string, text: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`${filePath} is not valid JSON: ${(error as Error).message}`);
  }
  if (!isRecord(parsed)) throw new Error(`${filePath} must contain a JSON object.`);
  return parsed;
}

function toConfig(filePath: string, settings: Record<string, unknown>, problem: string | undefined): SubagentConfig {
  const refusal = (setting: string, expected: string, value: unknown) =>
    new Error(`${filePath}: ${setting} must be ${expected}, got ${JSON.stringify(value)}.`);
  function positiveInteger(setting: string, value: unknown): number {
    if (typeof value === "number" && Number.isInteger(value) && value > 0) return value;
    throw refusal(setting, "a positive integer", value);
  }
  function oneOf<Choice>(setting: string, choices: readonly Choice[], value: unknown): Choice {
    const chosen = choices.find((choice) => choice === value);
    if (chosen !== undefined) return chosen;
    throw refusal(setting, `one of ${choices.map((choice) => JSON.stringify(choice)).join(", ")}`, value);
  }

  const { maxConcurrency, maxBatchSize, subagentExecution, history, board, commands, backgroundShortcut } = {
    ...DEFAULT_CONFIG,
    ...settings,
  };
  if (!isRecord(history)) throw refusal("history", "a JSON object", history);
  if (!isRecord(board)) throw refusal("board", "a JSON object", board);
  if (!isRecord(commands)) throw refusal("commands", "a JSON object", commands);
  const { enabled, retentionDays } = { ...DEFAULT_CONFIG.history, ...history };
  const { mode, maxTasks, order } = { ...DEFAULT_CONFIG.board, ...board };
  const { enabled: commandsEnabled, autoBackgroundSeconds } = { ...DEFAULT_CONFIG.commands, ...commands };
  if (typeof enabled !== "boolean") throw refusal("history.enabled", "true or false", enabled);
  if (typeof commandsEnabled !== "boolean") throw refusal("commands.enabled", "true or false", commandsEnabled);
  if (
    autoBackgroundSeconds !== "off" &&
    (typeof autoBackgroundSeconds !== "number" ||
      !Number.isSafeInteger(autoBackgroundSeconds) ||
      autoBackgroundSeconds < 1)
  )
    throw refusal(
      "commands.autoBackgroundSeconds",
      '"off" or a positive whole number of seconds',
      autoBackgroundSeconds,
    );
  return {
    maxConcurrency: positiveInteger("maxConcurrency", maxConcurrency),
    maxBatchSize: positiveInteger("maxBatchSize", maxBatchSize),
    subagentExecution: oneOf("subagentExecution", SUBAGENT_EXECUTIONS, subagentExecution),
    backgroundShortcut: oneOf("backgroundShortcut", BACKGROUND_SHORTCUTS, backgroundShortcut),
    history: {
      enabled,
      retentionDays: positiveInteger("history.retentionDays", retentionDays),
      ...(problem && { problem }),
    },
    board: {
      mode: oneOf("board.mode", BOARD_MODES, mode),
      maxTasks: oneOf("board.maxTasks", BOARD_LIMITS, maxTasks),
      order: oneOf("board.order", BOARD_ORDERS, order),
    },
    commands: {
      enabled: commandsEnabled,
      autoBackgroundSeconds,
    },
  };
}

export interface SettingsSource {
  agentDir: string;
  onUntrusted?: ((problem: string) => void) | undefined;
}

/** Rejects unless the settings can be shown and changed. */
export async function readConfig({ agentDir, onUntrusted }: SettingsSource): Promise<SubagentConfig> {
  const filePath = settingsFile(agentDir);
  if (!(await hasSettings(filePath))) return { ...DEFAULT_CONFIG };
  const problem = await verifySettings(filePath).then(
    () => undefined,
    (error: Error) => {
      // A later parse error must not hide a trust refusal.
      onUntrusted?.(error.message);
      return error.message;
    },
  );
  await refuseSpecialFile(filePath);
  return toConfig(filePath, parseSettings(filePath, await readFile(filePath, "utf8")), problem);
}

/** For running tasks, which do not need the settings if these are obstructed. */
export async function loadConfig(options: SettingsSource): Promise<SubagentConfig> {
  try {
    return await readConfig(options);
  } catch (error) {
    if (!(error instanceof ObstructedSettings)) throw error;
    // The user may have turned history on. The problem prevents saving, and `enabled` makes each call warn about it.
    const history = { ...DEFAULT_CONFIG.history, enabled: true, problem: error.message };
    return { ...DEFAULT_CONFIG, history };
  }
}

/** Another user could have written the settings, or could choose where they are saved. */
export class UntrustedSettings extends Error {}

function applyChange(settings: Record<string, unknown>, change: SettingsChange): Record<string, unknown> {
  const changed = { ...settings };
  for (const [key, value] of Object.entries(change)) {
    changed[key] = isRecord(value) ? { ...(settings[key] as object | undefined), ...value } : value;
  }
  return changed;
}

export interface SaveOptions {
  agentDir: string;
  change: SettingsChange;
  /**
   * Why the session once could not trust the settings. It stays for the whole session, even once the file is closed to
   * other users, because neither that nor saving proves who wrote what the file holds.
   */
  problem?: string | undefined;
}

const textIn = (file: string) => {
  try {
    return readFileSync(file, "utf8");
  } catch (error) {
    return unlessMissing(error);
  }
};

const LOCK_WAIT_MS = 1000;
const LOCK_POLL_MS = 20;

/**
 * Creates the file that only one Pi at a time can have, and rejects if another one keeps it. A Pi that is killed can
 * leave it behind. The user has to remove it then, because a Pi that did so could remove the new one of a third Pi.
 */
async function lockSettings(target: string): Promise<string> {
  const lock = `${target}.lock`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      writeFileSync(lock, "", { flag: "wx", mode: 0o600 });
      return lock;
    } catch (error) {
      if (errorCode(error) !== "EEXIST") throw error;
    }
    if (Date.now() >= deadline) throw new Error(`another Pi is saving the settings; if none is, remove ${lock}`);
    await delay(LOCK_POLL_MS);
  }
}

/** Applies the change to what the file holds by now, and leaves the file alone if any of that is invalid or untrusted. */
export async function saveConfig(options: SaveOptions): Promise<SubagentConfig> {
  const { agentDir, change, problem } = options;
  const filePath = settingsFile(agentDir);
  const exists = await hasSettings(filePath);
  await (exists ? verifySettings(filePath) : secureDirectory(dirname(filePath))).catch((cause: Error) => {
    throw new UntrustedSettings(cause.message, { cause });
  });
  if (exists) await refuseSpecialFile(filePath);
  const target = exists ? await realpath(filePath) : filePath;
  // Replacing the file would silently separate it from its other names.
  if (exists && (await stat(target)).nlink > 1) throw new Error(`${target} has more than one hard link`);

  // A write that fails or is cut off must not cost the user the settings that they had.
  const staged = `${target}.${randomUUID()}.tmp`;
  try {
    if (exists) await stageReplacement(target, staged);
    const before = textIn(target);
    const text = before ?? "{}";
    const settings = parseSettings(filePath, text);
    toConfig(filePath, settings, problem);
    const config = toConfig(filePath, applyChange(settings, change), problem);
    // A number in the file can have more digits than JavaScript keeps.
    const exact = JSON.parse(text, (_key, value, { source }) =>
      typeof value === "number" ? JSON.rawJSON(source!) : value,
    );
    const content = `${JSON.stringify(applyChange(exact, change), null, 2)}\n`;
    writeFileSync(staged, content, { mode: 0o600, flush: true });
    const lock = await lockSettings(target);
    let isUnchanged: boolean;
    try {
      isUnchanged = textIn(target) === before;
      if (isUnchanged) renameSync(staged, target);
    } finally {
      rmSync(lock, { force: true });
    }
    // Another Pi or an editor can have saved the file meanwhile, and the change applies to that then.
    return isUnchanged ? config : await saveConfig(options);
  } finally {
    await rm(staged, { force: true });
  }
}
