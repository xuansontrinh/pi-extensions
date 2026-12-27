import { lstat, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { isRecord } from "./events.js";
import { ownDirectory, verifySettings } from "./history.js";
import { errorCode } from "./process-ownership.js";
import type { SubagentConfig } from "./types.js";

export const DEFAULT_CONFIG: SubagentConfig = {
  maxConcurrency: 4,
  maxBatchSize: 8,
  history: { enabled: false, retentionDays: 14 },
};

export async function loadConfig({ agentDir }: { agentDir: string }): Promise<SubagentConfig> {
  const filePath = join(ownDirectory(agentDir), "settings.json");
  try {
    await lstat(filePath);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return { ...DEFAULT_CONFIG };
    throw error;
  }
  const problem = await verifySettings(filePath).then(
    () => undefined,
    (error: Error) => error.message,
  );
  // Reading a pipe or device might never end.
  if (!(await stat(filePath)).isFile()) {
    const unread = `${filePath} is not a regular file, so none of its settings apply`;
    // The user may have turned history on. The problem prevents saving, and `enabled` makes each call warn about it.
    return { ...DEFAULT_CONFIG, history: { ...DEFAULT_CONFIG.history, enabled: true, problem: unread } };
  }
  const text = await readFile(filePath, "utf8");

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`${filePath} is not valid JSON: ${(error as Error).message}`);
  }
  if (!isRecord(parsed)) throw new Error(`${filePath} must contain a JSON object.`);

  const refusal = (setting: string, expected: string, value: unknown) =>
    new Error(`${filePath}: ${setting} must be ${expected}, got ${JSON.stringify(value)}.`);
  function positiveInteger(setting: string, value: unknown): number {
    if (typeof value === "number" && Number.isInteger(value) && value > 0) return value;
    throw refusal(setting, "a positive integer", value);
  }

  const { maxConcurrency, maxBatchSize, history } = { ...DEFAULT_CONFIG, ...parsed };
  if (!isRecord(history)) throw refusal("history", "a JSON object", history);
  const { enabled, retentionDays } = { ...DEFAULT_CONFIG.history, ...history };
  if (typeof enabled !== "boolean") throw refusal("history.enabled", "true or false", enabled);
  return {
    maxConcurrency: positiveInteger("maxConcurrency", maxConcurrency),
    maxBatchSize: positiveInteger("maxBatchSize", maxBatchSize),
    history: {
      enabled,
      retentionDays: positiveInteger("history.retentionDays", retentionDays),
      ...(problem && { problem }),
    },
  };
}
