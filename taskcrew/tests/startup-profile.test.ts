import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { setImmediate } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { EXTENSION_MARKER, INSTRUCTIONS } from "./benchmarks/local-workload.js";
import { profileStartup } from "./benchmarks/startup-profile.js";
import { measureStartup } from "./benchmarks/startup.js";
import { makeBenchmarkContext } from "./support/benchmark-context.js";
import { localReply } from "./support/local-pi.js";
import { agentEnd, assistantEnd, jsonl, settled } from "./support/pi-events.js";
import { runToEnd } from "./support/run-agent.js";
import {
  extensionTimings,
  mainTimings,
  privateInstructions,
  privatePath,
  rawWarning,
  receiverPath,
  type Sample,
  scriptedSample,
  type Variant,
  variants,
} from "./support/startup-profile-samples.js";
import { withPendingWork } from "./support/temp-dir.js";

vi.mock("node:child_process", { spy: true });

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

function expectPrivateDataOmitted(report: Awaited<ReturnType<typeof profileStartup>>) {
  const serialized = JSON.stringify(report);
  for (const secret of [
    privateInstructions,
    privatePath,
    receiverPath,
    "marker.ts",
    "instruction-receiver.ts",
    rawWarning,
    "--- Startup Timings:",
    INSTRUCTIONS,
    EXTENSION_MARKER,
    localReply,
  ]) {
    expect(serialized).not.toContain(secret);
  }
}

it("exposes startup profiling as a separate opt-in npm command", async () => {
  const { scripts } = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")) as {
    scripts: Record<string, string>;
  };
  const profile = scripts["profile:startup"];
  expect(profile).toMatch(/\S/);
  expect(profile).not.toMatch(/\bnpm\s+(?:(?:run|run-script)\s+)?(?:benchmark|test)\b/);
  for (const script of ["benchmark", "test"]) {
    expect(scripts[script]).not.toBe(profile);
    for (const prefix of ["pre", "", "post"]) {
      expect(scripts[`${prefix}${script}`] ?? "").not.toMatch(/profile:startup|\bPI_TIMING=1\b/);
    }
  }
});

it("takes each requested repetition for plain, instruction-only and extension-only startup", async () => {
  const attempts = variants.flatMap((variant) => [0, 1].map((index) => [variant, index] as const));
  const runSample = vi.fn(async (variant: Variant, index: number) => ({
    ...scriptedSample(variant),
    requestedAt: 175 + index * 10,
  }));

  const report = await profileStartup({ samples: 2, runSample });

  expect(runSample).toHaveBeenCalledTimes(attempts.length);
  expect(runSample.mock.calls).toEqual(expect.arrayContaining(attempts));
  expect(report.results).toHaveLength(attempts.length);
  expect(report).toEqual({
    unit: "ms",
    results: expect.arrayContaining(
      attempts.map(([scenario, index]) => ({
        scenario,
        index,
        status: "success",
        metrics: {
          spawnToRequest: 75 + index * 10,
          piMain: 44,
          unattributed: 31 + index * 10,
          checkpoints: expect.objectContaining({ createAgentSessionRuntime: 35 }),
        },
      })),
    ),
  });
});

it("reports named receiver and local extension checkpoints without double counting or exposing private data", async () => {
  const report = await profileStartup({ samples: 1, runSample: async (variant) => scriptedSample(variant) });

  for (const [scenario, extensionModuleImport, extensionFactory] of [
    ["startup-instructions", 21, 1],
    ["startup-local-extension", 9, 2],
  ] as const) {
    expect(report.results).toContainEqual({
      scenario,
      index: 0,
      status: "success",
      metrics: {
        spawnToRequest: 75,
        piMain: 44,
        unattributed: 31,
        checkpoints: expect.objectContaining({
          createAgentSessionRuntime: 35,
          extensionModuleImport,
          extensionFactory,
        }),
      },
    });
  }
  expectPrivateDataOmitted(report);
});

it.each<{
  fault: string;
  reason: string;
  variant?: Variant;
  changes?: Partial<Sample>;
  missing?: "spawnedAt" | "requestedAt";
}>([
  { fault: "a missing spawn event", reason: "missing-timing-event", missing: "spawnedAt" },
  { fault: "a missing request event", reason: "missing-timing-event", missing: "requestedAt" },
  { fault: "missing Pi main diagnostics", reason: "missing-timing-event", changes: { diagnostics: rawWarning } },
  { fault: "a non-finite spawn event", reason: "invalid-measurements", changes: { spawnedAt: NaN } },
  { fault: "a request before spawn", reason: "invalid-measurements", changes: { requestedAt: 99 } },
  {
    fault: "a malformed Pi main total",
    reason: "invalid-measurements",
    changes: { diagnostics: mainTimings.replace(/TOTAL: \d+ms/, "TOTAL: malformed") },
  },
  {
    fault: "a Pi main total that disagrees with its checkpoints",
    reason: "invalid-measurements",
    changes: { diagnostics: mainTimings.replace(/TOTAL: \d+ms/, "TOTAL: 60ms") },
  },
  {
    fault: "a negative Pi checkpoint",
    reason: "invalid-measurements",
    changes: { diagnostics: mainTimings.replace("createAgentSessionRuntime: 35ms", "createAgentSessionRuntime: -1ms") },
  },
  {
    fault: "Pi main time greater than the spawn-to-request interval",
    reason: "invalid-measurements",
    changes: { requestedAt: 142 },
  },
  ...(["startup-instructions", "startup-local-extension"] as const).map((variant) => ({
    fault: `missing extension timings in ${variant}`,
    reason: "missing-timing-event",
    variant,
    changes: { diagnostics: mainTimings },
  })),
  {
    fault: "an extension total longer than the spawn-to-request interval",
    reason: "invalid-measurements",
    variant: "startup-local-extension",
    changes: { diagnostics: extensionTimings(privatePath, 65, 60) + mainTimings },
  },
  {
    fault: "missing custom instructions",
    reason: "invalid-outcome",
    variant: "startup-instructions",
    changes: { systemPrompt: privateInstructions },
  },
  {
    fault: "a missing local extension marker",
    reason: "invalid-outcome",
    variant: "startup-local-extension",
    changes: { systemPrompt: privateInstructions },
  },
  {
    fault: "unexpected instructions in plain startup",
    reason: "invalid-outcome",
    changes: { systemPrompt: `${privateInstructions}\n${INSTRUCTIONS}` },
  },
  {
    fault: "an unexpected extension marker in plain startup",
    reason: "invalid-outcome",
    changes: { systemPrompt: `${privateInstructions}\n${EXTENSION_MARKER}` },
  },
  {
    fault: "an unexpected extension marker with custom instructions",
    reason: "invalid-outcome",
    variant: "startup-instructions",
    changes: { systemPrompt: `${privateInstructions}\n${INSTRUCTIONS}\n${EXTENSION_MARKER}` },
  },
  {
    fault: "unexpected instructions with a local extension",
    reason: "invalid-outcome",
    variant: "startup-local-extension",
    changes: { systemPrompt: `${privateInstructions}\n${EXTENSION_MARKER}\n${INSTRUCTIONS}` },
  },
  { fault: "an unexpected reply", reason: "invalid-outcome", changes: { reply: privateInstructions } },
])(
  "invalidates only the affected measurement and awaits cleanup after $fault",
  async ({ reason, variant = "startup", changes, missing }) => {
    const cleaned: Variant[] = [];
    await withPendingWork(async (track) => {
      const runSample = async (scenario: Variant) => {
        const sample = {
          ...scriptedSample(scenario),
          cleanup: () =>
            track(
              setImmediate().then(() => {
                cleaned.push(scenario);
              }),
              () => {},
            ),
        };
        if (scenario !== variant) return sample;
        const invalid = { ...sample, ...changes };
        if (missing) delete invalid[missing];
        return invalid;
      };

      const report = await profileStartup({ samples: 1, runSample });

      expect(cleaned.sort()).toEqual([...variants].sort());
      expect(report.results).toHaveLength(variants.length);
      expect(report.results.find(({ scenario }) => scenario === variant)).toEqual({
        scenario: variant,
        index: 0,
        status: expect.stringMatching(/^(incomplete|failed)$/),
        reason,
      });
      for (const scenario of variants.filter((name) => name !== variant)) {
        expect(report.results).toContainEqual(expect.objectContaining({ scenario, index: 0, status: "success" }));
      }
      expectPrivateDataOmitted(report);
    });
  },
);

it.each(["execution", "cleanup"] as const)("reports a safe failure reason after an %s error", async (phase) => {
  const error = new Error(`${privateInstructions}\n${rawWarning}`);
  const cleanup = vi.fn(() => {
    const failure = Promise.reject(error);
    void failure.catch(() => undefined);
    return failure;
  });
  const runSample = async (variant: Variant, index: number) => {
    const sample = scriptedSample(variant);
    if (variant !== "startup" || index !== 0) return sample;
    if (phase === "execution") throw error;
    return { ...sample, cleanup };
  };

  const report = await profileStartup({ samples: 2, runSample });

  expect(cleanup).toHaveBeenCalledTimes(phase === "cleanup" ? 1 : 0);
  expect(report.results).toHaveLength(variants.length * 2);
  expect(report.results).toContainEqual({ scenario: "startup", index: 0, status: "failed", reason: `${phase}-error` });
  for (const scenario of variants) {
    expect(report.results).toContainEqual(expect.objectContaining({ scenario, index: 1, status: "success" }));
  }
  expectPrivateDataOmitted(report);
});

it("runs a normal TaskCrew child and returns its reply without enabling Pi startup diagnostics", async () => {
  vi.stubEnv("PI_TIMING", undefined);

  const result = await runToEnd([{ stdout: jsonl(assistantEnd(localReply), agentEnd(), settled()) }]);

  expect(result).toMatchObject({ status: "completed", output: localReply });
  expect(spawn).toHaveBeenCalled();
  for (const [, args, options] of vi.mocked(spawn).mock.calls) {
    const launchOptions = options ?? args;
    const env = (launchOptions && "env" in launchOptions ? launchOptions.env : undefined) ?? process.env;
    expect(env.PI_TIMING).not.toBe("1");
  }
  expect(process.env.PI_TIMING).toBeUndefined();
});

it("keeps the original startup benchmark uninstrumented and reports only its existing timings", async () => {
  vi.stubEnv("PI_TIMING", undefined);
  const context = await makeBenchmarkContext();
  const result = await measureStartup(
    context,
    { samples: 1, customInstructions: false, localExtension: false },
    {
      now: () => 0,
      startParent: async () => ({
        async delegate({ onSpawn, onRequest }) {
          expect(process.env.PI_TIMING).toBeUndefined();
          onSpawn();
          onRequest();
        },
        close() {},
      }),
    },
  );

  expect(result).toEqual({
    status: "success",
    metrics: {
      parentStartup: [0],
      firstDelegation: [0],
      subsequentDelegation: [0],
      spawnToRequest: [0, 0],
      requestToCompletion: [0, 0],
    },
  });
});
