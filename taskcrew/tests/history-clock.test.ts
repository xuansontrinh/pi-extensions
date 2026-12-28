import { readFileSync, renameSync } from "node:fs";
import { rename } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { DAY_MS, historyHome } from "./support/history.js";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, renameSync: vi.fn(actual.renameSync) };
});
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, rename: vi.fn(actual.rename) };
});

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllEnvs();
});

it("publishes a complete day offset after temporary contention and surfaces lasting or unexpected errors", async () => {
  const home = await historyHome();
  const clock = join(home.cwd, "clock-offset");
  const readClock = () => readFileSync(clock, "utf8");
  const renameError = (code: string) => Object.assign(new Error(`${code}: rename clock-offset`), { code });
  const realSync = vi.mocked(renameSync).getMockImplementation()!;
  const realAsync = vi.mocked(rename).getMockImplementation()!;
  let failuresLeft = 0;
  let attempts = 0;
  let published = "0";
  let error: ReturnType<typeof renameError>;
  const beforeReplace = (destination: unknown) => {
    if (destination !== clock) return;
    attempts++;
    expect(readClock()).toBe(published);
    if (failuresLeft > 0) {
      failuresLeft--;
      throw error;
    }
  };
  vi.mocked(renameSync).mockImplementation((from, to) => {
    beforeReplace(to);
    realSync(from, to);
  });
  vi.mocked(rename).mockImplementation(async (from, to) => {
    beforeReplace(to);
    await realAsync(from, to);
  });

  for (const [day, code] of [
    [40, "EPERM"],
    [41, "EBUSY"],
  ] as const) {
    error = renameError(code);
    failuresLeft = 2;
    await home.setDay(day);
    expect(failuresLeft).toBe(0);
    published = String(day * DAY_MS);
    expect(readClock()).toBe(published);
  }

  error = renameError("EPERM");
  failuresLeft = Infinity;
  await expect(home.setDay(42)).rejects.toMatchObject({ code: "EPERM" });
  expect(readClock()).toBe(published);

  error = renameError("EIO");
  failuresLeft = 1;
  attempts = 0;
  await expect(home.setDay(43)).rejects.toMatchObject({ code: "EIO" });
  expect(attempts).toBe(1);
  expect(readClock()).toBe(published);
});
