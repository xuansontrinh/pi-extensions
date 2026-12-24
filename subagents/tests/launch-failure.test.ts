import { describe, expect, it, vi } from "vitest";
import { runToEnd } from "./support/run-agent.js";

const LAUNCH_FAILURE_CODE = 42;

// Stands in for the Windows launcher: the stand-in child exits with the code the launcher reserves for a failed start.
vi.mock("../src/process-ownership.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/process-ownership.js")>();
  return {
    ...original,
    ownedLaunch: (...args: Parameters<typeof original.ownedLaunch>) => ({
      ...original.ownedLaunch(...args),
      launchFailureCode: LAUNCH_FAILURE_CODE,
    }),
  };
});

describe("runAgent launcher failures", () => {
  it("reports the launcher's diagnostic once, without claiming that pi exited", async () => {
    const result = await runToEnd([
      { stderr: "Failed to launch pi: CreateProcess failed with error 5\n" },
      { exit: LAUNCH_FAILURE_CODE },
    ]);

    expect(result.status).toBe("failed");
    expect(result.error).toBe("Failed to launch pi: CreateProcess failed with error 5");
  });

  it("still names the failure when the launcher wrote no diagnostic", async () => {
    const result = await runToEnd([{ exit: LAUNCH_FAILURE_CODE }]);

    expect(result).toMatchObject({ status: "failed", error: "Failed to launch pi" });
  });

  it("keeps the exit code and stderr of a genuine nonzero exit of pi", async () => {
    const result = await runToEnd([{ stderr: "model not found\n" }, { exit: 1 }]);

    expect(result.status).toBe("failed");
    expect(result.error).toBe("pi exited with code 1\nmodel not found");
  });
});
