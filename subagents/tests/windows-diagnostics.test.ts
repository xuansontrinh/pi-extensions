import { describe, expect, it, vi } from "vitest";
import { runWindowsDiagnostics } from "./support/windows-diagnostics.js";

type Kind = "normal" | "interrupted" | "cancellation";
const powershellKinds = ["normal", "interrupted"] as const;
const allKinds = [...powershellKinds, "cancellation"] as const;
const cleanObservation = (kind: Kind) => ({
  startMs: 100,
  ...(kind === "interrupted" ? { interruptMs: 102 } : {}),
  exitMs: 108,
  closeMs: 112,
  filesDuring: [] as string[],
  filesAtReturn: [] as string[],
  filesAfter: [] as string[],
});

describe("Windows diagnostics inputs", () => {
  it.each([
    { input: {}, kinds: allKinds, times: 10 },
    { input: { scenario: "powershell", repetitions: 1 }, kinds: powershellKinds, times: 1 },
    { input: { scenario: "cancellation", repetitions: "30" }, kinds: ["cancellation"], times: 30 },
    { input: { scenario: "both", repetitions: "02" }, kinds: allKinds, times: 2 },
  ] as const)("observes the selected kinds $times time(s) for $input", async ({ input, kinds, times }) => {
    const observe = vi.fn(async (kind: Kind) => cleanObservation(kind));

    await runWindowsDiagnostics(input, observe);

    const attempts = Array.from({ length: times }, (_, index) => kinds.map((kind) => [kind, index + 1])).flat();
    expect(observe).toHaveBeenCalledTimes(attempts.length);
    expect(observe.mock.calls).toEqual(expect.arrayContaining(attempts));
  });

  it.each([
    ...["", "all", "PowerShell", null, true].map((scenario) => ({ scenario })),
    ...[0, 31, -1, 1.5, NaN, Infinity, "0", "31", "1.0", "1e1", "0xA", " 1", "1x", "", null, true].map(
      (repetitions) => ({ repetitions }),
    ),
  ])("rejects %o before observing any process", async (input) => {
    const observe = vi.fn(async (kind: Kind) => cleanObservation(kind));

    await expect(
      runWindowsDiagnostics(input as Parameters<typeof runWindowsDiagnostics>[0], observe),
    ).rejects.toThrow();
    expect(observe).not.toHaveBeenCalled();
  });
});

describe("Windows diagnostics reports", () => {
  it("pairs normal and interrupted listings with elapsed timings and policy-file counts", async () => {
    const policyFiles = ["__PSScriptPolicyTest_listing.ps1", "__PSScriptPolicyTest_listing.psm1"];
    const report = await runWindowsDiagnostics({ scenario: "powershell", repetitions: 2 }, async (kind: Kind) => {
      const observation = cleanObservation(kind);
      if (kind === "interrupted") {
        return {
          ...observation,
          exitMs: 104,
          closeMs: 107,
          filesDuring: policyFiles,
          filesAtReturn: policyFiles,
          filesAfter: policyFiles.slice(1),
        };
      }
      return { ...observation, filesDuring: policyFiles.slice(0, 1) };
    });

    expect(report.runs).toHaveLength(4);
    expect(report.runs).toEqual(
      expect.arrayContaining(
        [1, 2].flatMap((attempt) => [
          expect.objectContaining({
            kind: "normal",
            attempt,
            exitMs: 8,
            closeMs: 12,
            filesDuring: 1,
            filesAtReturn: 0,
            filesAfter: 0,
          }),
          expect.objectContaining({
            kind: "interrupted",
            attempt,
            interruptMs: 2,
            exitMs: 4,
            closeMs: 7,
            filesDuring: 2,
            filesAtReturn: 2,
            filesAfter: 1,
          }),
        ]),
      ),
    );
    expect(report.runs).not.toContainEqual(
      expect.objectContaining({ kind: "normal", interruptMs: expect.any(Number) }),
    );
    expect(report.summary).toMatchObject({
      normal: { attempts: 2, transient: 0, persistent: 0 },
      interrupted: { attempts: 2, transient: 2, persistent: 2 },
    });
    expect(JSON.stringify(report)).not.toContain("__PSScriptPolicyTest_");
  });

  it("counts transient and persistent cancellation attempts by file identity without disclosing observation data", async () => {
    const paths = ["private-policy-script.ps1", "private-instructions.md"];
    const replacement = "private-replacement.psm1";
    const observations = [
      { filesAtReturn: paths, filesAfter: [] },
      { filesAtReturn: paths, filesAfter: [paths[1]!, replacement] },
      { filesAtReturn: paths, filesAfter: paths },
      { filesAtReturn: [], filesAfter: [replacement] },
      { filesAtReturn: [], filesAfter: [] },
    ];
    const privateData = {
      instructions: "test-private-instructions",
      fileContents: "test-private-file-contents",
      env: { DIAGNOSTICS_TEST_PRIVATE: "test-private-environment-value" },
    };
    vi.stubEnv("DIAGNOSTICS_TEST_PRIVATE", privateData.env.DIAGNOSTICS_TEST_PRIVATE);
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const consoleLogs = (["log", "info", "warn", "error", "debug", "dir"] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation(() => undefined),
    );
    try {
      const report = await runWindowsDiagnostics(
        { scenario: "cancellation", repetitions: observations.length },
        async (kind: Kind, attempt: number) => ({
          ...cleanObservation(kind),
          ...observations[attempt - 1]!,
          ...privateData,
        }),
      );

      expect(report.summary.cancellation).toMatchObject({ attempts: 5, transient: 2, persistent: 3 });
      expect(report.runs).toHaveLength(observations.length);
      expect(report.runs).toEqual(
        expect.arrayContaining(
          observations.map(({ filesAtReturn, filesAfter }, index) =>
            expect.objectContaining({
              kind: "cancellation",
              attempt: index + 1,
              filesAtReturn: filesAtReturn.length,
              filesAfter: filesAfter.length,
            }),
          ),
        ),
      );
      const output = [
        JSON.stringify([report, ...consoleLogs.map((log) => log.mock.calls)]),
        ...[...stdout.mock.calls, ...stderr.mock.calls].map(([chunk]) => String(chunk)),
      ].join("\n");
      for (const value of [
        ...paths,
        replacement,
        privateData.instructions,
        privateData.fileContents,
        privateData.env.DIAGNOSTICS_TEST_PRIVATE,
      ]) {
        expect(output).not.toContain(value);
      }
    } finally {
      for (const spy of [stdout, stderr, ...consoleLogs]) spy.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it("does not report a failed cancellation observation as a clean run", async () => {
    const observe = vi.fn().mockRejectedValue(new Error("Final observation was unavailable"));

    const report = await runWindowsDiagnostics({ scenario: "cancellation", repetitions: 1 }, observe).catch(
      () => "rejected" as const,
    );

    expect(observe).toHaveBeenCalledExactlyOnceWith("cancellation", 1);
    if (report !== "rejected") {
      expect(report.runs).not.toContainEqual(
        expect.objectContaining({ kind: "cancellation", attempt: 1, filesDuring: 0, filesAtReturn: 0, filesAfter: 0 }),
      );
    }
  });
});
