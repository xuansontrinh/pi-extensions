import { expect, it, vi } from "vitest";
import { measurePreparation } from "./benchmarks/preparation.js";
import { makeBenchmarkContext } from "./support/benchmark-context.js";

it.each([1, 10, 50] as const)(
  "measures each preparation operation through completion with %i agent definitions",
  async (agentCount) => {
    const context = await makeBenchmarkContext();
    const settings = { samples: 2, agentCount };
    let time = 100;
    const now = vi.fn(() => time);
    const operation = (...durations: number[]) =>
      vi.fn(async (_context: typeof context, _settings: typeof settings) => {
        const duration = durations.shift();
        if (duration === undefined) throw new Error("Unexpected preparation operation");
        time++;
        await Promise.resolve();
        time += duration - 1;
      });
    const discovery = operation(8, 3, 14, 5);
    const configuration = operation(2, 4);
    const trustLookup = operation(6, 9);
    const permissionVerification = operation(7, 11);

    await expect(
      measurePreparation(context, settings, { now, discovery, configuration, trustLookup, permissionVerification }),
    ).resolves.toEqual({
      status: "success",
      metrics: {
        discovery: [8, 14],
        configuration: [2, 4],
        trustLookup: [6, 9],
        permissionVerification: [7, 11],
        repeatedDiscovery: [3, 5],
      },
    });
    expect(discovery.mock.calls).toEqual(Array(4).fill([context, settings]));
    for (const step of [configuration, trustLookup, permissionVerification]) {
      expect(step.mock.calls).toEqual(Array(2).fill([context, settings]));
    }
    for (const args of now.mock.calls) expect(args).toEqual([]);
  },
);

it("returns a safe failure without partial timings when configuration loading fails", async () => {
  const context = await makeBenchmarkContext();
  const complete = async () => {};

  await expect(
    measurePreparation(
      context,
      { samples: 1, agentCount: 1 },
      {
        now: () => 100,
        discovery: complete,
        async configuration() {
          throw new Error("Synthetic private path: /private/configuration");
        },
        trustLookup: complete,
        permissionVerification: complete,
      },
    ),
  ).resolves.toEqual({ status: "failed", reason: "execution-error" });
});
