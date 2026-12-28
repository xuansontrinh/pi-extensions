import { defineConfig } from "vitest/config";
import type { Reporter } from "vitest/reporters";
import base from "../../vitest.config.js";
import type { Control } from "./delegation-reliability.js";

const suites = {
  "tool.test.ts": {
    "keeps overlapping calls to one limit and starts their tasks in submission order": { submissions: 2 },
    "returns a JSON array in input order with each reply verbatim when tasks finish out of order": {
      asyncSubmission: true,
    },
    "cancelling one call prevents only its own queued tasks from starting": { submissions: 2 },
  },
  "tool-regression.test.ts": {
    "return a cancelled call promptly without waiting for an earlier call's approval or letting later calls overtake it":
      { submissions: 3 },
    "dismisses the dialog and rejects when the call is cancelled, even if the dialog ignores its signal": {
      failureAfter: "dialog",
    },
    "does not hold up session shutdown": { failureAfter: "dialog" },
    "waits for a run whose cancellation cleanup is still finishing": { failureAfter: "runner" },
  },
  "task-titles.test.ts": {
    "is not passed to the child of a single task": {},
    "is not passed to the child of a batch in which one task has none": {},
  },
  "task-progress.test.ts": {
    "keep the order of the turns when that of the first is missing": { secondTurn: true },
    "keep the order of the turns when that of the first was saved in parts after that of the second": {
      secondTurn: true,
    },
  },
} satisfies Record<string, Record<string, Control>>;

const controls: Record<string, Control> = Object.assign({}, ...Object.values(suites));
const projects = [
  { mode: "delayed readiness", controls },
  { mode: "early assertion failure", controls },
  {
    mode: "assertion failure after readiness",
    controls: Object.fromEntries(Object.entries(controls).filter(([, control]) => control.failureAfter)),
  },
  { mode: "early tool rejection", controls: suites["task-titles.test.ts"] },
] as const;
const reporter: Reporter = {
  onTestRunEnd(modules) {
    for (const { mode, controls } of projects) {
      const names = Object.keys(controls);
      const ran = modules
        .filter(({ project }) => project.name === mode)
        .flatMap((module) => [...module.children.allTests()])
        .filter((test) => ["passed", "failed"].includes(test.result().state))
        .map(({ name }) => name);
      if (ran.length !== names.length || names.some((name) => !ran.includes(name))) {
        console.error(`${mode}: expected each focused callback to run; ran ${ran.length}/${names.length}`);
        process.exitCode = 1;
      }
    }
  },
};

export default defineConfig({
  test: {
    reporters: ["dot", reporter],
    projects: projects.map(({ mode, controls }) => ({
      test: {
        ...base.test,
        name: mode,
        include: Object.entries(suites)
          .filter(([, callbacks]) => Object.keys(callbacks).some((name) => name in controls))
          .map(([file]) => `tests/${file}`),
        setupFiles: [base.test?.setupFiles ?? [], "tests/support/delegation-reliability.ts"].flat(),
        sequence: { setupFiles: "list" },
        testNamePattern: new RegExp(`(?:${Object.keys(controls).join("|")})$`),
        provide: { delegationReliability: { mode, controls } },
      },
    })),
  },
});
