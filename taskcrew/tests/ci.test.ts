import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

type Environment = Record<string, InputValue>;

interface Step {
  name?: string;
  env?: Environment;
  if?: string;
  uses?: string;
  run?: string;
  "working-directory"?: string;
  with?: Record<string, unknown>;
}

interface Job {
  if?: string;
  env?: Environment;
  "runs-on"?: string;
  "timeout-minutes"?: number;
  permissions?: Record<string, string> | string;
  defaults?: { run?: { "working-directory"?: string } };
  strategy?: { matrix?: { os?: string[]; include?: { os?: string; shard?: string }[] } };
  steps?: Step[];
}

type InputValue = string | boolean | number;
interface DispatchInput {
  type?: string;
  default?: InputValue;
  options?: string[];
}

interface Workflow {
  env?: Environment;
  on?: Record<
    string,
    { branches?: string[]; paths?: string[]; "paths-ignore"?: string[]; inputs?: Record<string, DispatchInput> } | null
  >;
  permissions?: Record<string, string> | string;
  concurrency?: { group?: string; "cancel-in-progress"?: boolean | string };
  jobs?: Record<string, Job>;
}

const workflowUrl = new URL("../../.github/workflows/taskcrew.yml", import.meta.url);
const source = readFileSync(workflowUrl, "utf8");
const workflow = parse(source) as Workflow;
const jobs = Object.values(workflow.jobs ?? {});
const dispatchInputs = workflow.on?.workflow_dispatch?.inputs ?? {};
const defaults = Object.fromEntries(Object.entries(dispatchInputs).map(([name, input]) => [name, input.default]));
const scenarioInput = Object.entries(dispatchInputs).find(([, input]) => input.default === "both");
const repetitionsInput = Object.entries(dispatchInputs).find(([, input]) => String(input.default) === "10");
const { scripts } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
  scripts: Record<string, string>;
};
const normalEvents = ["push", "pull_request", "workflow_dispatch"] as const;
type EventName = (typeof normalEvents)[number];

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

function targetsTaskCrewPackage(job: Job, step: Step): boolean {
  const directory = step["working-directory"] ?? job.defaults?.run?.["working-directory"];
  return directory === "taskcrew" || /--prefix[ =]taskcrew\b/.test(step.run ?? "");
}

function selected(
  condition: string | undefined,
  event: EventName,
  inputs = event === "workflow_dispatch" ? defaults : {},
  runner?: { os: keyof typeof runnerPrefixes; label: string },
): boolean {
  if (condition === undefined) return true;
  // Substitute GitHub context values before evaluating the boolean operators.
  const expression = condition.trim().replace(/^\$\{\{|\}\}$/g, "");
  const predicate = expression.replace(
    /'(?:[^']|'')*'|github\.event_name|(?:github\.event\.)?inputs\.[\w-]+|runner\.os|matrix\.os|true\b|false\b|&&|\|\||[()!=\s]|./gs,
    (token) => {
      if (token.startsWith("'")) return JSON.stringify(token.slice(1, -1).replaceAll("''", "'").toLowerCase());
      if (token === "github.event_name") return JSON.stringify(event);
      if (token === "runner.os") return JSON.stringify(runner?.os.toLowerCase() ?? "");
      if (token === "matrix.os") return JSON.stringify(runner?.label.toLowerCase() ?? "");
      const [, eventContext, name] = /^(github\.event\.)?inputs\.(.+)$/.exec(token) ?? [];
      if (name) {
        const value = inputs[name] ?? "";
        return JSON.stringify(eventContext || typeof value === "string" ? String(value).toLowerCase() : value);
      }
      if (/^(?:true|false|&&|\|\||[()!=\s])$/.test(token)) return token;
      throw new Error(`Unsupported workflow condition: ${condition}`);
    },
  );
  return Boolean(runInNewContext(predicate, {}, { timeout: 100 }));
}

function runSteps(event: EventName, platform: keyof typeof runnerPrefixes, command: RegExp): Step[] {
  return jobs
    .filter((job) => selected(job.if, event))
    .flatMap((job) =>
      runnerLabels(job)
        .filter((label) => label.startsWith(runnerPrefixes[platform]))
        .flatMap((label) =>
          (job.steps ?? []).filter(
            (step) =>
              selected(step.if, event, undefined, { os: platform, label }) &&
              command.test(step.run ?? "") &&
              targetsTaskCrewPackage(job, step),
          ),
        ),
    );
}

const fullTest = /^\s*npm\s+(?:--prefix[ =]taskcrew\s+)?(?:run\s+)?test\s*$/m;

function windowsDiagnosticsMode() {
  const normalJobs = jobs.filter((job) => normalEvents.some((event) => selected(job.if, event)));
  for (const [name, input] of Object.entries(dispatchInputs)) {
    if (name === scenarioInput?.[0] || name === repetitionsInput?.[0]) continue;
    const alternatives = input.type === "boolean" ? [false, true] : (input.options ?? []);
    for (const value of alternatives.filter((value) => value !== input.default)) {
      const inputs = { ...defaults, [name]: value };
      const enabled = jobs.filter((job) => selected(job.if, "workflow_dispatch", inputs));
      if (enabled.length > 0 && enabled.every((job) => !normalJobs.includes(job))) return { inputs, jobs: enabled };
    }
  }
}

function investigationCommands(job: Job, step: Step): string[] {
  const launcher =
    /^(?:&\s*)?(?:node(?:\.exe)?|(?:(?:npx|npm(?:\s+--prefix[ =]taskcrew)?\s+exec)\s+(?:--\s+)?)?(?:tsx|vitest))\s+/i;
  const entryPoint =
    /^(?:--[\w-]+(?:=\S+)?\s+)*(?:run\s+)?["']?(?:[\w./\\-]*[/\\])?windows-diagnostics[\w.-]*\.[cm]?[jt]s["']?(?=\s|$)/i;
  return (step.run ?? "").split(/\r?\n/).flatMap((line) => {
    const command = line.trim();
    const npmRun = /^(?:&\s*)?npm\s+(?:--prefix[ =]taskcrew\s+)?(?:run\s+)?([\w:-]+)(?:\s+--)?(?=\s|$)(.*)$/.exec(
      command,
    );
    const script = npmRun?.[1] && targetsTaskCrewPackage(job, step) ? scripts[npmRun[1]] : undefined;
    const invocation = script ? `${script}${npmRun?.[2]}` : command;
    const args = invocation.replace(launcher, "");
    return args !== invocation && entryPoint.test(args) && !/\bwindows-diagnostics\.test\.ts\b/.test(args)
      ? [invocation]
      : [];
  });
}

describe("TaskCrew GitHub Actions workflow", () => {
  describe("triggers", () => {
    it.each(["push", "pull_request"])("runs on %s", (event) => {
      expect(workflow.on).toHaveProperty(event);
    });

    it.each(["push", "pull_request"])("limits %s runs to the extension and the workflow itself", (event) => {
      const paths = workflow.on?.[event]?.paths ?? [];

      expect(paths).toContain("taskcrew/**");
      expect(paths).toContain(".github/workflows/taskcrew.yml");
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

    describe.each(normalEvents)("%s with default inputs", (event) => {
      it.each(["Linux", "Windows"] as const)(
        "installs from the lockfile, type checks and runs all tests on %s",
        (platform) => {
          expect(runSteps(event, platform, /\bnpm\b.*\bci\b/)).not.toHaveLength(0);
          expect(runSteps(event, platform, /\bnpm\b.*\brun typecheck\b/)).not.toHaveLength(0);
          if (platform === "Linux") {
            expect(runSteps(event, platform, fullTest)).not.toHaveLength(0);
          } else {
            const windows = jobs
              .filter((job) => selected(job.if, event))
              .flatMap((job) => job.strategy?.matrix?.include ?? [])
              .filter(({ os }) => os?.startsWith("windows"));
            const count = windows.length;
            expect(count).toBeGreaterThan(1);
            expect(windows.map(({ shard }) => shard).sort()).toEqual(
              Array.from({ length: count }, (_, i) => `${i + 1}/${count}`).sort(),
            );
            const sharded =
              /^npm --prefix taskcrew test -- --shard=\$\{\{ matrix\.shard \}\} --maxWorkers=2 --testTimeout=15000$/;
            expect(runSteps(event, platform, sharded)).toHaveLength(count);
          }
        },
      );

      it("checks formatting on Linux only", () => {
        const format = /\bnpm\b.*\brun format:check\b/;
        expect(runSteps(event, "Linux", format)).not.toHaveLength(0);
        expect(runSteps(event, "Windows", format)).toHaveLength(0);
      });

      it("does not narrow the test run to a subset of test files", () => {
        for (const platform of ["Linux", "Windows"] as const) {
          for (const step of runSteps(event, platform, /\bnpm\b.*\btest\b/)) {
            expect(step.run).not.toMatch(/tests\/|--exclude|--testNamePattern|\s-t\s/);
          }
        }
      });
    });
  });

  describe("manual Windows diagnostics", () => {
    it("runs only the Windows investigation instead of the normal checks", () => {
      const mode = windowsDiagnosticsMode();
      expect(mode, "jobs selected only by a separate opt-in manual input").toBeDefined();
      const inputNames = [scenarioInput?.[0], repetitionsInput?.[0]];
      for (const job of mode!.jobs) {
        const labels = runnerLabels(job);
        expect(labels).not.toHaveLength(0);
        for (const label of labels) {
          expect(label.startsWith(runnerPrefixes.Windows)).toBe(true);
          const steps = (job.steps ?? []).filter((step) =>
            selected(step.if, "workflow_dispatch", mode!.inputs, { os: "Windows", label }),
          );
          const wired = steps.some((step) => {
            const environment = { ...workflow.env, ...job.env, ...step.env };
            return investigationCommands(job, step).some((command) => {
              const references = [command, ...Object.values(environment)].flatMap((value) =>
                Array.from(
                  String(value).matchAll(/\$\{\{\s*(?:github\.event\.)?inputs\.([\w-]+)\s*\}\}/g),
                  (match) => match[1],
                ),
              );
              return inputNames.every((name) => name !== undefined && references.includes(name));
            });
          });
          expect(wired, "an active Windows diagnostic invocation receiving both dispatch inputs").toBe(true);
          for (const step of steps) {
            expect(step.run ?? "").not.toMatch(fullTest);
            expect(step.run ?? "").not.toMatch(/\bnpm\b.*\brun (?:typecheck|format:check)\b/);
          }
        }
      }
    });

    it("offers exactly PowerShell, cancellation and both, defaulting to both with ten repetitions", () => {
      expect(scenarioInput?.[1].type, "scenario choice defaulting to both").toBe("choice");
      expect([...(scenarioInput?.[1].options ?? [])].sort()).toEqual(["both", "cancellation", "powershell"]);
      expect(repetitionsInput, "repetition input defaulting to ten").toBeDefined();
    });

    it("sets an explicit timeout on each investigation job", () => {
      const mode = windowsDiagnosticsMode();
      expect(mode, "jobs selected only by a separate opt-in manual input").toBeDefined();
      for (const job of mode!.jobs) {
        expect(Number.isInteger(job["timeout-minutes"])).toBe(true);
        expect(job["timeout-minutes"]).toBeGreaterThan(0);
      }
    });
  });
});
