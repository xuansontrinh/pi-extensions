import { readFile, readdir, stat } from "node:fs/promises";
import { afterEach, expect, it, vi } from "vitest";
import { runScenario } from "./benchmarks/harness.js";
import { buildReport } from "./benchmarks/report.js";
import { isolateTempDir } from "./support/isolated-run.js";
import { withPendingWork, writeFileIn } from "./support/temp-dir.js";

type Scenario = Parameters<typeof runScenario>[0];
type Callback = Parameters<typeof runScenario>[1];

const metrics = { discovery: [12], configuration: [3] };
const measured = { status: "success" as const, metrics };
const incomplete = { status: "incomplete" as const, reason: "missing-timing-event" as const };

afterEach(() => vi.unstubAllEnvs());

async function runWithRegisteredCleanup(scenario: Scenario, callback: Callback, cleanupError?: Error) {
  const scratch = await isolateTempDir();
  const directories: string[] = [];
  const cleaned: string[] = [];

  const result = await withPendingWork(async (track) => {
    const outcome = await runScenario(scenario, async (context) => {
      const { cwd, agentDir, onCleanup } = context;
      directories.push(cwd, agentDir);
      const projectFile = await writeFileIn(cwd, "project.txt", "project");
      await writeFileIn(agentDir, "profile.txt", "profile");
      onCleanup(() => {
        cleaned.push("synchronous");
      });
      if (cleanupError) {
        onCleanup(() => {
          const failure = Promise.reject(cleanupError);
          void failure.catch(() => undefined);
          return failure;
        });
      }
      onCleanup(() =>
        track(
          readFile(projectFile, "utf8").then((content) => {
            cleaned.push(content);
          }),
          () => {},
        ),
      );
      return callback(context);
    });

    expect(cleaned.sort()).toEqual(["project", "synchronous"]);
    return outcome;
  });

  for (const dir of directories) await expect(stat(dir)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(readdir(scratch)).resolves.toEqual([]);
  return result;
}

it("returns complete measurements after cleaning up a successful scenario", async () => {
  const scenario = "agent-discovery";
  const result = await runWithRegisteredCleanup(scenario, () => measured);

  expect(result).toEqual({ scenario, ...measured });
});

it("cleans up an incomplete scenario and reports its reason without partial timings", async () => {
  const scenario = "startup";
  const result = await runWithRegisteredCleanup(scenario, () => incomplete);
  const withPartialTimings = { ...result, metrics } as typeof result;

  expect(result).toEqual({ scenario, ...incomplete });
  expect(buildReport([withPartialTimings]).results).toEqual([{ scenario, ...incomplete }]);
});

it.each(["execution", "cleanup"] as const)(
  "cleans up after %s errors and reports a stable failure reason without raw errors or timings",
  async (phase) => {
    const scenario = "agent-discovery";
    const outcomes = [];

    for (const id of ["first", "second"]) {
      const code = `synthetic-${phase}-${id}`;
      const error = Object.assign(new Error(`Synthetic private path: /private/${id}`), { code });
      const result = await runWithRegisteredCleanup(
        scenario,
        () => {
          if (phase === "execution") throw error;
          return measured;
        },
        phase === "cleanup" ? error : undefined,
      );
      const withPartialTimings = { ...result, metrics } as typeof result;

      expect(result).toEqual({ scenario, status: "failed", reason: expect.stringMatching(/\S/) });
      expect(JSON.stringify(result)).not.toContain(code);
      expect(JSON.stringify(result)).not.toContain(error.message);
      expect(buildReport([withPartialTimings]).results).toEqual([result]);
      outcomes.push(result);
    }

    expect(outcomes[0]).toEqual(outcomes[1]);
  },
);

it.each([
  { invalid: "a missing metric", samples: { discovery: [12] } },
  { invalid: "an empty sample array", samples: { ...metrics, discovery: [] } },
  { invalid: "a non-numeric sample", samples: { ...metrics, discovery: [12, "15"] } },
  { invalid: "a NaN sample", samples: { ...metrics, discovery: [12, NaN] } },
  { invalid: "an infinite sample", samples: { ...metrics, discovery: [12, Infinity] } },
  { invalid: "a negative sample", samples: { ...metrics, discovery: [12, -1] } },
])("does not return success for $invalid", async ({ samples }) => {
  const invalid = { status: "success", metrics: samples } as unknown as Awaited<ReturnType<Callback>>;
  const result = await runScenario("agent-discovery", () => invalid);

  expect(["incomplete", "failed"]).toContain(result.status);
});
