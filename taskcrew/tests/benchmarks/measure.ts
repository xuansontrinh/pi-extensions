import { performance } from "node:perf_hooks";

function isElapsedMs(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

export function assertSampleCount(samples: number): void {
  if (!Number.isSafeInteger(samples) || samples < 1) throw new RangeError("Invalid sample count");
}

export async function measure(operation: () => unknown, now = () => performance.now()): Promise<number> {
  const start = now();
  await operation();
  const elapsed = now() - start;
  if (!isElapsedMs(elapsed)) throw new RangeError("Invalid elapsed time");
  return elapsed;
}

export function copySamples(value: unknown): number[] | undefined {
  if (!Array.isArray(value) || !value.length) return undefined;
  const samples: number[] = [];
  for (let index = 0; index < value.length; index++) {
    const sample: unknown = value[index];
    if (!isElapsedMs(sample)) return undefined;
    samples.push(sample);
  }
  return samples;
}

export function summarize(samples: number[]) {
  const sorted = samples.toSorted((a, b) => a - b);
  const count = sorted.length;
  if (count === 0) throw new RangeError("No timing samples");
  const lower = sorted[Math.floor((count - 1) / 2)]!;
  const upper = sorted[Math.floor(count / 2)]!;
  const sum = lower + upper;
  return {
    samples: [...samples],
    count,
    median: Number.isFinite(sum) ? sum / 2 : lower / 2 + upper / 2,
    min: sorted[0]!,
    max: sorted[count - 1]!,
  };
}
