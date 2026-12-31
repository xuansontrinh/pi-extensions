import type { RunResult } from "../../src/runner.js";
import { emptyUsage } from "../../src/types.js";

export const completed = (output: string): RunResult => ({ status: "completed", output, usage: emptyUsage });
export const failed = (error: string): RunResult => ({ status: "failed", error, usage: emptyUsage });
export const cancelled: RunResult = { status: "cancelled", usage: emptyUsage };
