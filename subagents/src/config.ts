import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { SubagentConfig } from "./types.js";

export const DEFAULT_CONFIG: SubagentConfig = { maxConcurrency: 4, maxBatchSize: 8 };

export async function loadConfig({ agentDir }: { agentDir: string }): Promise<SubagentConfig> {
  const filePath = join(agentDir, "subagents.json");
  let text: string;
  try {
    text = await readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { ...DEFAULT_CONFIG };
    throw error;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`${filePath} is not valid JSON: ${(error as Error).message}`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${filePath} must contain a JSON object with maxConcurrency and maxBatchSize.`);
  }

  const config = { ...DEFAULT_CONFIG };
  for (const setting of Object.keys(DEFAULT_CONFIG) as (keyof SubagentConfig)[]) {
    const value = (parsed as Record<string, unknown>)[setting];
    if (value === undefined) continue;
    if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
      throw new Error(`${filePath}: ${setting} must be a positive integer, got ${JSON.stringify(value)}.`);
    }
    config[setting] = value;
  }
  return config;
}
