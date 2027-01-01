import { onTestFinished } from "vitest";
import type { runScenario } from "../benchmarks/harness.js";
import { makeTempDir } from "./temp-dir.js";

export type BenchmarkContext = Parameters<Parameters<typeof runScenario>[1]>[0];

export async function makeBenchmarkContext(): Promise<BenchmarkContext> {
  return {
    cwd: await makeTempDir(),
    agentDir: await makeTempDir(),
    signal: new AbortController().signal,
    onCleanup: (cleanup) => onTestFinished(() => cleanup()),
  };
}
