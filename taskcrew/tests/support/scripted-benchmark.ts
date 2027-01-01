import { expect, vi } from "vitest";
import { type BenchmarkContext, makeBenchmarkContext } from "./benchmark-context.js";

type Operation<Settings> = (context: BenchmarkContext, settings: Settings) => Promise<void>;

export async function expectScriptedMeasurements<Settings extends { samples: number }, Metric extends string>(
  measure: (
    context: BenchmarkContext,
    settings: NoInfer<Settings>,
    dependencies: { now: () => number } & Record<NoInfer<Metric>, Operation<NoInfer<Settings>>>,
  ) => Promise<unknown>,
  settings: Settings,
  metrics: Record<Metric, readonly number[]>,
) {
  const context = await makeBenchmarkContext();
  let time = 100;
  const now = vi.fn(() => time);
  const steps = (Object.keys(metrics) as Metric[]).map((metric) => {
    const durations = [...metrics[metric]];
    return [
      metric,
      vi.fn<Operation<Settings>>(async () => {
        const duration = durations.shift();
        if (duration === undefined) throw new Error(`Unexpected ${metric} operation`);
        time += duration / 2;
        await Promise.resolve();
        time += duration / 2;
      }),
    ] as const;
  });
  const operations = Object.fromEntries<Operation<Settings>>(steps) as Record<Metric, Operation<Settings>>;

  await expect(measure(context, settings, { ...operations, now })).resolves.toEqual({ status: "success", metrics });
  for (const [, operation] of steps) {
    expect(operation.mock.calls).toEqual(Array.from({ length: settings.samples }, () => [context, settings]));
  }
  for (const args of now.mock.calls) expect(args).toEqual([]);
}
