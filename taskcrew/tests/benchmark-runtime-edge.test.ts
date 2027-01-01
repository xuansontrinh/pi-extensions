import { execFileSync } from "node:child_process";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { DefaultResourceLoader } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import { measureDelegation } from "./benchmarks/delegation.js";
import { runScenario } from "./benchmarks/harness.js";
import { setupLocalWorkload } from "./benchmarks/local-workload.js";
import { measurePreparation } from "./benchmarks/preparation.js";
import { measureStartup } from "./benchmarks/startup.js";
import { makeBenchmarkContext } from "./support/benchmark-context.js";
import { isolateTempDir } from "./support/isolated-run.js";
import { writeFileIn } from "./support/temp-dir.js";

afterEach(() => vi.unstubAllEnvs());

it.each([0, 0.5])(
  "rejects %s samples before timing or executing startup, preparation or delegation",
  async (samples) => {
    const context = await makeBenchmarkContext();
    const now = vi.fn(() => 0);
    const operation = vi.fn(async () => {
      throw new Error("Unexpected benchmark operation");
    });
    const failed = { status: "failed", reason: "execution-error" };

    await expect(
      measureStartup(
        context,
        { samples, customInstructions: false, localExtension: false },
        { now, startParent: operation },
      ),
    ).resolves.toEqual(failed);
    await expect(
      measurePreparation(
        context,
        { samples, agentCount: 1 },
        {
          now,
          discovery: operation,
          configuration: operation,
          trustLookup: operation,
          permissionVerification: operation,
        },
      ),
    ).resolves.toEqual(failed);
    await expect(
      measureDelegation(
        context,
        { samples, mode: "foreground", taskCount: 1, concurrency: 2 },
        { now, execute: operation },
      ),
    ).resolves.toEqual(failed);
    expect(now).not.toHaveBeenCalled();
    expect(operation).not.toHaveBeenCalled();
  },
);

it.each(["success", "failed"] as const)(
  "isolates Pi home discovery and restores the environment after %s",
  async (status) => {
    const originalHome = await isolateTempDir();
    const originalProfile = status === "success" ? originalHome : undefined;
    vi.stubEnv("HOME", originalHome);
    vi.stubEnv("USERPROFILE", originalProfile);
    const writeSkill = (dir: string, name: string) =>
      writeFileIn(
        dir,
        `.agents/skills/${name}/SKILL.md`,
        `---\nname: ${name}\ndescription: Synthetic test skill.\n---\n`,
      );
    await writeSkill(originalHome, "original-home-skill");
    let homeDir!: string;
    let parentHome: string | undefined;
    let childEnv: string | undefined;
    let skills: string[] | undefined;

    const outcome = await runScenario("foreground-1", async (context) => {
      await setupLocalWorkload(context, {});
      homeDir = join(context.agentDir, "home");
      parentHome = homedir();
      childEnv = execFileSync(
        process.execPath,
        [
          "-e",
          'console.log(JSON.stringify([process.env.HOME, process.env.USERPROFILE, require("node:os").homedir()]))',
        ],
        { encoding: "utf8", timeout: 5_000 },
      ).trim();
      await writeSkill(homeDir, "benchmark-home-skill");
      const loader = new DefaultResourceLoader({ cwd: context.cwd, agentDir: context.agentDir, noExtensions: true });
      await loader.reload();
      skills = loader.getSkills().skills.map(({ name }) => name);
      if (status === "failed") throw new Error("Synthetic workload failure");
      return { status, metrics: { submissionToCompletion: [1], queueWait: [0], execution: [1], taskCompletion: [1] } };
    });

    expect(outcome.status).toBe(status);
    expect(parentHome).toBe(homeDir);
    expect(childEnv).toBe(JSON.stringify([homeDir, homeDir, homeDir]));
    expect(skills).toEqual(["benchmark-home-skill"]);
    expect(process.env.HOME).toBe(originalHome);
    expect(process.env.USERPROFILE).toBe(originalProfile);
    await expect(stat(homeDir)).rejects.toMatchObject({ code: "ENOENT" });
  },
);

it("retains the first launch and request timestamps despite later progress or requests", async () => {
  const context = await makeBenchmarkContext();
  let time = 0;
  const result = await measureStartup(
    context,
    { samples: 1, customInstructions: false, localExtension: false },
    {
      now: () => time,
      startParent: async () => ({
        async delegate({ onSpawn, onRequest }) {
          onSpawn();
          time += 2;
          onRequest();
          time += 3;
          onSpawn();
          onRequest();
          time += 4;
        },
        close() {},
      }),
    },
  );

  expect(result).toMatchObject({ status: "success", metrics: { spawnToRequest: [2, 2], requestToCompletion: [7, 7] } });
});

it("does not report startup timings when parent disposal fails", async () => {
  const context = await makeBenchmarkContext();
  const result = await measureStartup(
    context,
    { samples: 1, customInstructions: false, localExtension: false },
    {
      now: () => 0,
      startParent: async () => ({
        async delegate({ onSpawn, onRequest }) {
          onSpawn();
          onRequest();
        },
        async close() {
          throw new Error("Synthetic private path: /private/cleanup");
        },
      }),
    },
  );

  expect(result).toEqual({ status: "failed", reason: "execution-error" });
});

it("allows acknowledgement timings only for background scenarios", async () => {
  const metrics = {
    submissionToCompletion: [10],
    queueWait: [0],
    execution: [9],
    taskCompletion: [9],
    acknowledgement: [1],
  };
  const measured = { status: "success" as const, metrics };

  await expect(runScenario("background-1", () => measured)).resolves.toEqual({ scenario: "background-1", ...measured });
  await expect(runScenario("foreground-1", () => measured)).resolves.toEqual({
    scenario: "foreground-1",
    status: "incomplete",
    reason: "invalid-measurements",
  });
});
