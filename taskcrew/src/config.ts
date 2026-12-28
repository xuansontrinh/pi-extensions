import { randomUUID } from "node:crypto";
import { renameSync, writeFileSync } from "node:fs";
import { lstat, readFile, realpath, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isRecord } from "./events.js";
import { ownDirectory, secureDirectory, stageReplacement, verifySettings } from "./history.js";
import { errorCode } from "./process-ownership.js";
import { BOARD_LIMITS, BOARD_MODES, BOARD_ORDERS, type SubagentConfig } from "./types.js";

export const DEFAULT_CONFIG: SubagentConfig = {
  maxConcurrency: 4,
  maxBatchSize: 8,
  history: { enabled: false, retentionDays: 14 },
  board: { mode: "compact", maxTasks: "auto", order: "active" },
};

/** Only the settings to change, also within a group. */
export type SettingsChange = { [Key in keyof SubagentConfig]?: Partial<SubagentConfig[Key]> };

export const settingsFile = (agentDir: string) => join(ownDirectory(agentDir), "settings.json");

async function hasSettings(filePath: string): Promise<boolean> {
  try {
    await lstat(filePath);
    return true;
  } catch (error) {
    if (errorCode(error) === "ENOENT") return false;
    throw error;
  }
}

/** Reading a pipe or device might never end. */
const isReadable = async (filePath: string) => (await stat(filePath)).isFile();
const unreadable = (filePath: string) => `${filePath} is not a regular file, so none of its settings apply`;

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

  const { maxConcurrency, maxBatchSize, history, board } = { ...DEFAULT_CONFIG, ...settings };
  if (!isRecord(history)) throw refusal("history", "a JSON object", history);
  if (!isRecord(board)) throw refusal("board", "a JSON object", board);
  const { enabled, retentionDays } = { ...DEFAULT_CONFIG.history, ...history };
  const { mode, maxTasks, order } = { ...DEFAULT_CONFIG.board, ...board };
  if (typeof enabled !== "boolean") throw refusal("history.enabled", "true or false", enabled);
  return {
    maxConcurrency: positiveInteger("maxConcurrency", maxConcurrency),
    maxBatchSize: positiveInteger("maxBatchSize", maxBatchSize),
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
  };
}

export async function loadConfig({ agentDir }: { agentDir: string }): Promise<SubagentConfig> {
  const filePath = settingsFile(agentDir);
  if (!(await hasSettings(filePath))) return { ...DEFAULT_CONFIG };
  const problem = await verifySettings(filePath).then(
    () => undefined,
    (error: Error) => error.message,
  );
  if (!(await isReadable(filePath))) {
    // The user may have turned history on. The problem prevents saving, and `enabled` makes each call warn about it.
    const history = { ...DEFAULT_CONFIG.history, enabled: true, problem: unreadable(filePath) };
    return { ...DEFAULT_CONFIG, history };
  }
  return toConfig(filePath, parseSettings(filePath, await readFile(filePath, "utf8")), problem);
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
  /** What the settings had when they were loaded, because saving does not make them any more trustworthy. */
  problem?: string | undefined;
}

/** Applies the change to what the file holds by now, and leaves the file alone if any of that is invalid or untrusted. */
export async function saveConfig({ agentDir, change, problem }: SaveOptions): Promise<SubagentConfig> {
  const filePath = settingsFile(agentDir);
  const exists = await hasSettings(filePath);
  await (exists ? verifySettings(filePath) : secureDirectory(dirname(filePath))).catch((cause: Error) => {
    throw new UntrustedSettings(cause.message, { cause });
  });
  if (exists && !(await isReadable(filePath))) throw new Error(unreadable(filePath));
  const target = exists ? await realpath(filePath) : filePath;
  // Replacing the file would silently separate it from its other names.
  if (exists && (await stat(target)).nlink > 1) throw new Error(`${target} has more than one hard link`);

  // A write that fails or is cut off must not cost the user the settings that they had.
  const staged = `${target}.${randomUUID()}.tmp`;
  try {
    if (exists) await stageReplacement(target, staged);
    const text = exists ? await readFile(target, "utf8") : "{}";
    const settings = parseSettings(filePath, text);
    toConfig(filePath, settings, problem);
    const config = toConfig(filePath, applyChange(settings, change), problem);
    // A number in the file can have more digits than JavaScript keeps.
    const exact = JSON.parse(text, (_key, value, { source }) =>
      typeof value === "number" ? JSON.rawJSON(source!) : value,
    );
    const content = `${JSON.stringify(applyChange(exact, change), null, 2)}\n`;
    writeFileSync(staged, content, { mode: 0o600, flush: true });
    renameSync(staged, target);
    return config;
  } finally {
    await rm(staged, { force: true });
  }
}
