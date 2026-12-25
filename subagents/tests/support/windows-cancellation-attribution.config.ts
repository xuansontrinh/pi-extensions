import { defineConfig } from "vitest/config";
import type { Reporter } from "vitest/reporters";
import base from "../../vitest.config.js";
import type { AttributionReport } from "./windows-cancellation-attribution.js";

const testNamePattern =
  /returns failed with a warning when the termination tool fails after the child has already exited$/;

const reporter: Reporter = {
  onTestRunEnd(modules, errors, reason) {
    const targets = modules
      .flatMap((module) => [...module.children.allTests()])
      .filter(({ name }) => testNamePattern.test(name));
    const [test] = targets;
    const report = (test?.meta() as { cancellationAttribution?: AttributionReport } | undefined)
      ?.cancellationAttribution;
    const result = test?.result();
    const atAssertion = report?.atAssertion;
    const complete =
      targets.length === 1 &&
      report?.sequenceConfirmed &&
      atAssertion &&
      report.unclassified === 0 &&
      report.processes.some(({ role, startMs }) => role === "listing" && startMs !== undefined) &&
      report.processes.every(
        ({ role, tempAsExpected }) => (report.mode === "shared" && role !== "listing") || tempAsExpected,
      ) &&
      !errors.length &&
      modules.every((module) => !module.errors().length);
    let outcome = "incomplete";
    if (process.platform !== "win32") outcome = "native-windows-required";
    else if (complete) {
      const { cleanupAssertionFailed, guidedWindowMatched, mode, policyPair } = report;
      const guided = mode !== "shared" && mode !== "split";
      if (
        reason === "failed" &&
        result?.state === "failed" &&
        policyPair &&
        cleanupAssertionFailed &&
        result.errors.length === 1
      ) {
        outcome = "matching-failure";
      } else if (
        reason === "passed" &&
        result?.state === "passed" &&
        Object.values(atAssertion).every((count) => count === 0)
      ) {
        outcome = guided && !guidedWindowMatched ? "guidance-missed" : "no-leftovers";
      } else {
        outcome = "different-failure";
      }
    }
    // The test's normal assertion diff contains Dirent paths and names; publish only the scoped observation.
    console.log(JSON.stringify({ outcome, ...report }));
    if (outcome !== "no-leftovers") process.exitCode = 1;
  },
};

export default defineConfig({
  test: {
    ...base.test,
    include: ["tests/cancellation-lifecycle.test.ts"],
    setupFiles: [base.test?.setupFiles ?? [], "tests/support/windows-cancellation-attribution.ts"].flat(),
    sequence: { setupFiles: "list" },
    testNamePattern,
    silent: true,
    reporters: [reporter],
  },
});
