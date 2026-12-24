import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createWindowsHost, type WindowsHost } from "./support/cleanup-harness.js";

const mocks = vi.hoisted(() => ({ execFile: vi.fn(), spawn: vi.fn() }));

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  ...mocks,
}));

describe("Windows cancellation when taskkill stalls", () => {
  let host: WindowsHost;

  beforeEach(() => {
    host = createWindowsHost(mocks);
  });

  afterEach(() => host.restore());

  async function cancelWithStalledTaskkill() {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    host.list([1, 0, 1], [200, 1, 9_000_000], [201, 200, 9_000_100]);
    host.jobMembers = [200, 201];
    host.stall.taskkill = true;
    const launcher = host.launcher("stops");
    const run = host.startRun(launcher);
    await vi.advanceTimersByTimeAsync(10);
    return { run, launcher };
  }

  it("ends the job members and returns failed with the cleanup warning when the helper responds", async () => {
    const { run } = await cancelWithStalledTaskkill();

    run.cancel();
    await vi.advanceTimersByTimeAsync(10_000);

    expect(run.result?.status).toBe("failed");
    expect(run.result?.error).toMatch(/may still be running/i);
    expect(host.calls).toEqual(["taskkill 200", "job terminate"]);
    expect(host.jobMembers).toEqual([]);
    expect(host.memberKills()).toEqual([]);
  });

  it("requests no termination from a helper that does not answer, and starts nothing after the result", async () => {
    host.stall.helper = true;
    const { run, launcher } = await cancelWithStalledTaskkill();

    run.cancel();
    await vi.advanceTimersByTimeAsync(10_000);
    const before = host.requestCounts();

    host.releaseDelayed();
    launcher.close();
    await vi.advanceTimersByTimeAsync(30_000);

    expect(run.result?.status).toBe("failed");
    expect(run.result?.error).toMatch(/may still be running/i);
    expect(host.helpers.flatMap(({ requests }) => requests)).not.toContain("terminate");
    expect(host.requestCounts()).toEqual(before);
    expect(host.calls).not.toContain("job terminate");
  });
});
