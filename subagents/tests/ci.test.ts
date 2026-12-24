import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

interface Step {
  name?: string;
  if?: string;
  uses?: string;
  run?: string;
  "working-directory"?: string;
  with?: Record<string, unknown>;
}

interface Job {
  if?: string;
  "runs-on"?: string;
  permissions?: Record<string, string> | string;
  defaults?: { run?: { "working-directory"?: string } };
  strategy?: { matrix?: { os?: string[]; include?: { os?: string }[] } };
  steps?: Step[];
}

interface Workflow {
  on?: Record<string, { branches?: string[]; paths?: string[]; "paths-ignore"?: string[] } | null>;
  permissions?: Record<string, string> | string;
  concurrency?: { group?: string; "cancel-in-progress"?: boolean | string };
  jobs?: Record<string, Job>;
}

const workflowUrl = new URL("../../.github/workflows/subagents.yml", import.meta.url);
const source = readFileSync(workflowUrl, "utf8");
const workflow = parse(source) as Workflow;
const jobs = Object.values(workflow.jobs ?? {});

const runnerPrefixes = { Linux: "ubuntu", macOS: "macos", Windows: "windows" } as const;

function runnerLabels(job: Job): string[] {
  const label = job["runs-on"] ?? "";
  if (!label.includes("matrix.os")) return [label];
  const matrix = job.strategy?.matrix;
  return [...(matrix?.os ?? []), ...(matrix?.include ?? []).map((entry) => entry.os ?? "")];
}

function runsOn(job: Job, platform: keyof typeof runnerPrefixes): boolean {
  return runnerLabels(job).some((label) => label.startsWith(runnerPrefixes[platform]));
}

function targetsSubagentsPackage(job: Job, step: Step): boolean {
  const directory = step["working-directory"] ?? job.defaults?.run?.["working-directory"];
  return directory === "subagents" || /--prefix[ =]subagents\b/.test(step.run ?? "");
}

function unconditionalRunSteps(platform: keyof typeof runnerPrefixes, command: RegExp): Step[] {
  return jobs
    .filter((job) => runsOn(job, platform) && job.if === undefined)
    .flatMap((job) => (job.steps ?? []).filter((step) => step.if === undefined).map((step) => ({ job, step })))
    .filter(({ job, step }) => command.test(step.run ?? "") && targetsSubagentsPackage(job, step))
    .map(({ step }) => step);
}

describe("subagents GitHub Actions workflow", () => {
  describe("triggers", () => {
    it.each(["push", "pull_request"])("runs on %s", (event) => {
      expect(workflow.on).toHaveProperty(event);
    });

    it.each(["push", "pull_request"])("limits %s runs to the extension and the workflow itself", (event) => {
      const paths = workflow.on?.[event]?.paths ?? [];

      expect(paths).toContain("subagents/**");
      expect(paths).toContain(".github/workflows/subagents.yml");
      expect(paths).not.toContain("**");
    });

    it("does not run untrusted pull requests with write access or secrets", () => {
      expect(workflow.on).not.toHaveProperty("pull_request_target");
      expect(workflow.on).not.toHaveProperty("workflow_run");
    });
  });

  describe("permissions", () => {
    it("grants only read access to repository contents by default", () => {
      expect(workflow.permissions).toEqual({ contents: "read" });
    });

    it("never widens permissions for an individual job", () => {
      for (const job of jobs) {
        if (typeof job.permissions === "string") expect(job.permissions).toBe("read-all");
        else
          expect(Object.values(job.permissions ?? {}).every((level) => level === "read" || level === "none")).toBe(
            true,
          );
      }
    });

    it("needs no model credentials, API keys or repository secrets", () => {
      expect(source).not.toMatch(/\bsecrets\./);
      expect(source).not.toMatch(/API_KEY|_TOKEN\b/i);
    });
  });

  describe("superseded runs", () => {
    it("cancels in-progress runs for the same branch or pull request", () => {
      const { group, "cancel-in-progress": cancel } = workflow.concurrency ?? {};

      expect(cancel === true || cancel === "true").toBe(true);
      expect(group).toMatch(/github\.(ref|head_ref)/);
    });
  });

  describe("hosted runner checks", () => {
    it("checks out the repository and installs Node.js on every job", () => {
      expect(jobs.length).toBeGreaterThan(0);
      for (const job of jobs) {
        const uses = (job.steps ?? []).map((step) => step.uses ?? "");
        const setupNode = (job.steps ?? []).find((step) => step.uses?.startsWith("actions/setup-node@"));

        expect(uses.some((action) => action.startsWith("actions/checkout@"))).toBe(true);
        expect(setupNode?.with?.["node-version"]).toBeTruthy();
      }
    });

    it("does not schedule macOS runners", () => {
      expect(jobs.some((job) => runsOn(job, "macOS"))).toBe(false);
    });

    const testPlatforms = ["Linux", "Windows"] as const;

    it.each(testPlatforms)("installs dependencies from the lockfile on %s", (platform) => {
      expect(unconditionalRunSteps(platform, /\bnpm\b.*\bci\b/)).not.toHaveLength(0);
    });

    it.each(testPlatforms)("type checks on %s", (platform) => {
      expect(unconditionalRunSteps(platform, /\bnpm\b.*\brun typecheck\b/)).not.toHaveLength(0);
    });

    it.each(testPlatforms)("runs the full test suite on %s", (platform) => {
      expect(unconditionalRunSteps(platform, /\bnpm\b.*\b(test|run test)\b(?! -- )/)).not.toHaveLength(0);
    });

    it("does not narrow the test run to a subset of test files", () => {
      const commands = jobs.flatMap((job) => (job.steps ?? []).map((step) => step.run ?? ""));

      for (const command of commands.filter((run) => /\bnpm\b.*\btest\b/.test(run))) {
        expect(command).not.toMatch(/tests\/|--exclude|--testNamePattern|\s-t\s/);
      }
    });

    it("checks formatting on Linux", () => {
      expect(unconditionalRunSteps("Linux", /\bnpm\b.*\brun format:check\b/)).not.toHaveLength(0);
    });

    it("does not check formatting on Windows", () => {
      const platform = "Windows";
      expect(unconditionalRunSteps(platform, /format:check/)).toHaveLength(0);
      for (const job of jobs.filter((candidate) => runsOn(candidate, platform))) {
        for (const step of job.steps ?? []) {
          if (/format:check/.test(step.run ?? "")) expect(step.if).toMatch(/Linux|ubuntu/);
        }
      }
    });
  });
});
