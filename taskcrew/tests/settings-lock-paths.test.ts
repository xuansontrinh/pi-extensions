import { AssertionError } from "node:assert";
import { writeFileSync } from "node:fs";
import { readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { expect, it, onTestFinished, vi } from "vitest";
import { saveConfig } from "../src/config.js";
import { gate } from "./support/display.js";
import { patient } from "./support/inspection.js";
import { settingsHome, settingsLockPath } from "./support/settings.js";
import { makeTempDir, withPendingWork } from "./support/temp-dir.js";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, writeFileSync: vi.fn(actual.writeFileSync) };
});

const before = '{"history":{"enabled":true}}';
const owner = "owned by the competing Pi";
const change = { board: { mode: "full" } } as const;

const lockAttempts = () => vi.mocked(writeFileSync).mock.calls.map(([path]) => path);

async function lockedSettings() {
  const home = await settingsHome(before);
  const lock = `${await realpath(home.file)}.lock`;
  await writeFile(lock, owner);
  return { ...home, lock };
}

async function aliasedSettings() {
  const home = await lockedSettings();
  const alias = join(await makeTempDir(), "alias");
  await symlink(await realpath(home.agentDir), alias, "junction");
  const rawFile = join(alias, "taskcrew", "settings.json");
  expect(`${rawFile}.lock`).not.toBe(home.lock);
  expect(await readFile(`${rawFile}.lock`, "utf8")).toBe(owner);
  return { ...home, rawFile };
}

it(
  "finds the lock through a different path spelling and preserves the competing save",
  { timeout: 30_000 },
  async () => {
    const { agentDir, file, lock, rawFile } = await aliasedSettings();
    const observedLock = await settingsLockPath(rawFile);
    vi.mocked(writeFileSync).mockClear();
    const saving = saveConfig({ agentDir, change });
    const settled = Promise.allSettled([saving]);
    try {
      await vi.waitFor(() => expect(lockAttempts()).toContain(observedLock), patient);
      expect(await readFile(file, "utf8")).toBe(before);
      await writeFile(rawFile, '{"history":{"enabled":false}}');
    } finally {
      await rm(lock, { force: true }).finally(() => settled);
    }
    expect(observedLock).toBe(lock);
    expect((await saving).history.enabled).toBe(false);
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ history: { enabled: false }, ...change });
  },
);

it("identifies the canonical lock in the refusal and leaves both files unchanged", { timeout: 30_000 }, async () => {
  const { agentDir, file, lock, rawFile } = await aliasedSettings();
  const refusedLock = await settingsLockPath(rawFile);
  await expect(saveConfig({ agentDir, change })).rejects.toThrow(refusedLock);

  expect(refusedLock).toBe(lock);

  expect(await readFile(file, "utf8")).toBe(before);
  expect(await readFile(lock, "utf8")).toBe(owner);
});

it.each([
  { ending: "success", failure: undefined },
  { ending: "an early assertion failure", failure: new AssertionError({ message: "early settings assertion" }) },
])("releases and settles a competing save before returning $ending", { timeout: 30_000 }, async ({ failure }) => {
  const { agentDir, file, lock } = await lockedSettings();
  let saved: unknown;
  vi.mocked(writeFileSync).mockClear();

  const scope = withPendingWork(async (track) => {
    const saving = saveConfig({ agentDir, change }).then(async () => {
      saved = JSON.parse(await readFile(file, "utf8"));
    });
    track(saving, () => rm(lock));
    await vi.waitFor(() => expect(lockAttempts()).toContain(lock), patient);
    if (failure) throw failure;
  });
  if (failure) await expect(scope).rejects.toBe(failure);
  else await scope;

  expect(saved).toEqual({ history: { enabled: true }, ...change });
});

it.each([
  { ending: "the body succeeds", failure: undefined },
  { ending: "the body fails", failure: new AssertionError({ message: "original settings assertion" }) },
])("observes a lock refusal before $ending", { timeout: 30_000 }, async ({ failure }) => {
  const { agentDir, lock } = await lockedSettings();
  let settled = false;

  const scope = withPendingWork(async (track) => {
    const saving = saveConfig({ agentDir, change }).finally(() => {
      settled = true;
    });
    track(saving, () => rm(lock));
    await vi.waitFor(() => expect(settled).toBe(true), patient);
    await nextTurn();
    if (failure) throw failure;
  });
  if (failure) await expect(scope).rejects.toBe(failure);
  else await expect(scope).rejects.toThrow(`another Pi is saving the settings; if none is, remove ${lock}`);
});

it("settles a pending lock refusal without masking the earlier assertion", { timeout: 30_000 }, async () => {
  const { agentDir, lock } = await lockedSettings();
  const failure = new AssertionError({ message: "early settings assertion" });
  const release = gate();
  onTestFinished(release.open);
  vi.mocked(writeFileSync).mockClear();
  let refusal: unknown;

  await expect(
    withPendingWork(async (track) => {
      const saving = saveConfig({ agentDir, change }).catch(async (error: unknown) => {
        await release.opened;
        refusal = error;
        throw error;
      });
      track(saving, release.open);
      await vi.waitFor(() => expect(lockAttempts()).toContain(lock), patient);
      throw failure;
    }),
  ).rejects.toBe(failure);

  expect(refusal).toMatchObject({ message: expect.stringContaining("another Pi is saving the settings") });
});
