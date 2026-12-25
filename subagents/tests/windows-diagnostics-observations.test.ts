import { describe, expect, it } from "vitest";
import { checkCancellationResult } from "./support/windows-diagnostics-native.js";
import { IncompleteNativeObservation, runWindowsDiagnostics, type Observation } from "./support/windows-diagnostics.js";

const observation: Observation = {
  startMs: 200,
  interruptMs: 220,
  returnMs: 221,
  exitMs: 225,
  closeMs: 230,
  filesDuring: ["__PSScriptPolicyTest_sample.ps1", "private-instructions.md"],
  filesAtReturn: ["private-instructions.md"],
  filesAfter: ["private-instructions.md"],
};

describe("Windows diagnostics lifecycle observations", () => {
  it("distinguishes policy files from other entries and shows that a return can precede exit and close", async () => {
    const report = await runWindowsDiagnostics({ scenario: "cancellation", repetitions: 1 }, async () => observation);

    expect(report.runs).toMatchObject([
      { returnMs: 21, exitMs: 25, closeMs: 30, filesDuring: 2, policyFiles: { during: 1, atReturn: 0, after: 0 } },
    ]);
    expect(report.summary.cancellation).toEqual({ attempts: 1, transient: 0, persistent: 1 });
  });

  it.each([{ exitMs: NaN }, { closeMs: 224 }, { interruptMs: 226 }, { returnMs: 199 }])(
    "rejects an incomplete lifecycle with %o",
    async (timing) => {
      await expect(
        runWindowsDiagnostics({ scenario: "cancellation", repetitions: 1 }, async () => ({
          ...observation,
          ...timing,
        })),
      ).rejects.toThrow("Incomplete Windows diagnostics observation: cancellation, attempt 1.");
    },
  );

  it("rejects the expected termination error when it also reports a scratch cleanup failure", () => {
    const termination = { status: "failed", error: "taskkill exited with code 1" } as const;
    expect(() => checkCancellationResult(termination)).not.toThrow();
    expect(() =>
      checkCancellationResult({
        ...termination,
        error: `${termination.error}\nFailed to clean up after the Windows launcher: private scratch path`,
      }),
    ).toThrow(new IncompleteNativeObservation("Windows scratch cleanup failed."));
  });

  it("rejects without exposing details from an observation error", async () => {
    await expect(
      runWindowsDiagnostics({ scenario: "cancellation", repetitions: 1 }, async () => {
        throw new IncompleteNativeObservation("private environment value");
      }),
    ).rejects.toEqual(new Error("Incomplete Windows diagnostics observation: cancellation, attempt 1."));
  });
});
