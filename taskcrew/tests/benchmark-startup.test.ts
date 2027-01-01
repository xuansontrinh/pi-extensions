import { setImmediate } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { measureStartup } from "./benchmarks/startup.js";
import { makeBenchmarkContext } from "./support/benchmark-context.js";
import { withPendingWork } from "./support/temp-dir.js";

type DelegationEvents = { onSpawn: () => void; onRequest: () => void };

it.each([
  { customInstructions: false, localExtension: false },
  { customInstructions: true, localExtension: false },
  { customInstructions: false, localExtension: true },
])(
  "times parent startup and two sequential delegations per parent (instructions=$customInstructions, local extension=$localExtension)",
  async (variant) => {
    const context = await makeBenchmarkContext();
    const settings = { samples: 2, ...variant };
    const scripts = [
      {
        startup: 11,
        delegations: [
          [2, 3, 13],
          [4, 7, 17],
        ],
      },
      {
        startup: 19,
        delegations: [
          [6, 11, 23],
          [8, 13, 29],
        ],
      },
    ] as const;
    const lifecycle: string[] = [];
    let sample = 0;
    let time = 100;
    const now = vi.fn(() => time);

    await withPendingWork(async (track) => {
      const startParent = vi.fn(async (_context: typeof context, _settings: typeof settings) => {
        const script = scripts[sample++];
        if (!script) throw new Error("Unexpected parent start");
        lifecycle.push("parent start");
        await Promise.resolve();
        time += script.startup;
        const delegations = [...script.delegations];
        return {
          async delegate({ onSpawn, onRequest }: DelegationEvents) {
            const timing = delegations.shift();
            if (!timing) throw new Error("Unexpected delegation");
            const [launch, request, completion] = timing;
            lifecycle.push("delegate");
            time += launch;
            onSpawn();
            time += request;
            onRequest();
            await Promise.resolve();
            time += completion;
            lifecycle.push("delegation complete");
          },
          close: () =>
            track(
              setImmediate().then(() => {
                time += 100;
                lifecycle.push("parent closed");
              }),
              () => {},
            ),
        };
      });

      await expect(measureStartup(context, settings, { now, startParent })).resolves.toEqual({
        status: "success",
        metrics: {
          parentStartup: [11, 19],
          firstDelegation: [18, 40],
          subsequentDelegation: [28, 50],
          spawnToRequest: [3, 7, 11, 13],
          requestToCompletion: [13, 17, 23, 29],
        },
      });
      expect(startParent.mock.calls).toEqual([
        [context, settings],
        [context, settings],
      ]);
      const parentLifecycle = [
        "parent start",
        "delegate",
        "delegation complete",
        "delegate",
        "delegation complete",
        "parent closed",
      ];
      expect(lifecycle).toEqual([...parentLifecycle, ...parentLifecycle]);
      for (const args of now.mock.calls) expect(args).toEqual([]);
    });
  },
);

it.each([
  {
    interruption: "a missing spawn event",
    skip: "spawn",
    outcome: { status: "incomplete", reason: "missing-timing-event" },
  },
  {
    interruption: "a missing request event",
    skip: "request",
    outcome: { status: "incomplete", reason: "missing-timing-event" },
  },
  { interruption: "a rejected delegation", skip: "neither", outcome: { status: "failed", reason: "execution-error" } },
])("awaits parent closure and returns a safe outcome after $interruption", async ({ skip, outcome }) => {
  const context = await makeBenchmarkContext();
  const settings = { samples: 1, customInstructions: false, localExtension: false };
  let delegation = 0;
  let closed = false;

  await withPendingWork(async (track) => {
    const result = await measureStartup(context, settings, {
      now: () => 100,
      startParent: async () => ({
        async delegate({ onSpawn, onRequest }: DelegationEvents) {
          delegation++;
          if (delegation === 1 || skip !== "spawn") onSpawn();
          if (delegation === 1 || skip !== "request") onRequest();
          if (delegation === 2 && skip === "neither") throw new Error("Synthetic private path: /private/startup");
        },
        close: () =>
          track(
            setImmediate().then(() => {
              closed = true;
            }),
            () => {},
          ),
      }),
    });
    expect(result).toEqual(outcome);
    expect(closed).toBe(true);
  });
});
