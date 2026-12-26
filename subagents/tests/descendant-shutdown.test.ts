import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { once } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { terminateProcessTree } from "../src/process-tree.js";
import { spawnMarkedChild } from "./support/marked-child.js";
import { expectGone, isAlive, readPid } from "./support/processes.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, readFile: vi.fn(actual.readFile) };
});

const startLeaf = `spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" })`;

// Starts a detached descendant, records its pid and, depending on the mode, exits at once or only when told to stop.
const childScript = `
  const { spawn } = require("node:child_process");
  const { writeFileSync } = require("node:fs");
  const [mode, pidFile, readyFile] = process.argv.slice(1);
  const startLeaf = () => {
    const leaf = ${startLeaf};
    writeFileSync(pidFile, String(leaf.pid));
    leaf.unref();
  };
  if (mode === "exit-at-once") startLeaf();
  else {
    process.on("SIGTERM", () => {
      startLeaf();
      process.exit();
    });
    writeFileSync(readyFile, "");
    setInterval(() => {}, 1000);
  }
`;

async function startChild(mode: "exit-at-once" | "start-leaf-when-stopped") {
  const marker = randomUUID();
  const { child, dir } = await spawnMarkedChild(childScript, marker, (dir) => [
    mode,
    join(dir, "leaf.pid"),
    join(dir, "ready"),
  ]);
  const pidFile = join(dir, "leaf.pid");
  const readyFile = join(dir, "ready");
  if (mode === "exit-at-once") await once(child, "exit");
  else await vi.waitFor(() => expect(existsSync(readyFile)).toBe(true), { timeout: 10_000, interval: 5 });
  return { child, marker, pidFile };
}

const actualReadFile = (await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")).readFile;

afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(readFile).mockImplementation(actualReadFile);
});

describe.skipIf(process.platform === "win32")("terminateProcessTree shutdown races", () => {
  it("stops a descendant that the child starts while it is being stopped", async () => {
    const { child, marker, pidFile } = await startChild("start-leaf-when-stopped");

    await terminateProcessTree(child, marker);

    expect(isAlive(await readPid(pidFile))).toBe(false);
  });

  it("stops a descendant of a child whose exit has already been observed", async () => {
    const { child, marker, pidFile } = await startChild("exit-at-once");
    const leaf = await readPid(pidFile);
    expect(isAlive(leaf)).toBe(true);

    await terminateProcessTree(child, marker);

    expect(isAlive(leaf)).toBe(false);
  });

  it("resolves at once when an exited child has no descendants left", async () => {
    const { child, marker, pidFile } = await startChild("exit-at-once");
    await terminateProcessTree(child, marker);
    expect(isAlive(await readPid(pidFile))).toBe(false);

    await expect(terminateProcessTree(child, marker)).resolves.toBeUndefined();
  });

  it("reports unconfirmed cleanup when a process cannot be shown to have exited", async () => {
    const { child, marker, pidFile } = await startChild("exit-at-once");
    const leaf = await readPid(pidFile);
    const kill = process.kill.bind(process);
    vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      if (pid === leaf && signal === 0) throw Object.assign(new Error("not permitted"), { code: "EPERM" });
      return kill(pid, signal as NodeJS.Signals);
    });

    await expect(terminateProcessTree(child, marker)).rejects.toThrow(/could not confirm/);

    vi.restoreAllMocks();
    await expectGone(leaf);
  }, 15_000);
});

describe.skipIf(process.platform !== "linux")("terminateProcessTree environment listing", () => {
  it("reports unconfirmed cleanup when a process environment cannot be read", async () => {
    const { child, marker, pidFile } = await startChild("exit-at-once");
    const leaf = await readPid(pidFile);
    vi.mocked(readFile).mockImplementation(((path: Parameters<typeof actualReadFile>[0], ...rest: unknown[]) =>
      path === `/proc/${leaf}/environ`
        ? Promise.reject(Object.assign(new Error("input/output error"), { code: "EIO" }))
        : (actualReadFile as (...args: unknown[]) => unknown)(path, ...rest)) as typeof readFile);

    await expect(terminateProcessTree(child, marker)).rejects.toThrow(/input\/output error/);
  });

  it("does not report processes that vanish or belong to another user", async () => {
    const { child, marker } = await startChild("exit-at-once");
    vi.mocked(readFile).mockImplementation((() =>
      Promise.reject(Object.assign(new Error("gone"), { code: "ENOENT" }))) as typeof readFile);

    await expect(terminateProcessTree(child, marker)).resolves.toBeUndefined();
  });
});
