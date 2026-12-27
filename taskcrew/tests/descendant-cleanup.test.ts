import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmod } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { RUN_MARKER_VARIABLE } from "../src/process-ownership.js";
import { terminateProcessTree } from "../src/process-tree.js";
import { spawnMarkedChild } from "./support/marked-child.js";
import { blockFor, expectStoppedAtRemoval, isAlive, readPid, readPidSync, recordSignals } from "./support/processes.js";
import { makeTempDir, writeFileIn } from "./support/temp-dir.js";

// The grandchild ignores SIGTERM and records its pid only once that is in effect.
const grandchildScript = `
  process.on("SIGTERM", () => {});
  require("node:fs").writeFileSync(process.argv[1], String(process.pid));
  setInterval(() => {}, 1000);
`;

const childScript = `
  const { spawn } = require("node:child_process");
  const { existsSync } = require("node:fs");
  const [pidFile, options] = process.argv.slice(1);
  const { exitWhenStarted, sameGroup } = JSON.parse(options);
  spawn(process.execPath, ["-e", ${JSON.stringify(grandchildScript)}, pidFile], { detached: !sameGroup, stdio: "ignore" }).unref();
  setInterval(() => { if (exitWhenStarted && existsSync(pidFile)) process.exit(); }, 5);
`;

async function startChild(options: { exitWhenStarted?: boolean; sameGroup?: boolean } = {}) {
  const marker = randomUUID();
  const { child, dir } = await spawnMarkedChild(childScript, marker, (dir) => [
    join(dir, "leaf.pid"),
    JSON.stringify(options),
  ]);
  const pidFile = join(dir, "leaf.pid");
  if (!options.exitWhenStarted) return { child, dir, marker, grandchild: await readPid(pidFile) };

  // The child exits without the event loop noticing, as when it ends just as cancellation begins.
  const grandchild = readPidSync(pidFile);
  blockFor(300);
  return { child, dir, marker, grandchild };
}

function expectStoppedIndividually(pid: number, targets: ReturnType<typeof recordSignals>) {
  expect(targets("SIGTERM")).toContain(pid);
  expect(targets("SIGKILL")).toContain(pid);
  expect(isAlive(pid)).toBe(false);
}

describe.skipIf(process.platform === "win32")("terminateProcessTree descendants", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([
    ["its own process group individually", false],
    ["the child's process group only through the group", true],
  ])("asks the child to stop only once, and a descendant in %s", async (_name, sameGroup) => {
    const { child, marker, grandchild } = await startChild({ sameGroup });
    const targets = recordSignals();

    await terminateProcessTree(child, marker);

    expect(targets("SIGTERM")).toEqual(sameGroup ? [-child.pid!] : [-child.pid!, grandchild]);
    expect(isAlive(grandchild)).toBe(false);
  });

  it("kills a surviving member of the child's process group through the group again, not individually", async () => {
    const { child, marker, grandchild } = await startChild({ sameGroup: true });
    const kill = process.kill.bind(process);
    const targets = recordSignals();
    vi.spyOn(process, "kill").mockImplementation((target, signal) => {
      // The first request succeeds without effect, as when its members are still exiting at the next listing.
      if (signal === "SIGKILL" && targets("SIGKILL").length === 1) return true;
      return kill(target, signal as NodeJS.Signals);
    });

    await terminateProcessTree(child, marker);

    expect(targets("SIGKILL").slice(0, 2)).toEqual([-child.pid!, -child.pid!]);
    expect(isAlive(grandchild)).toBe(false);
  });

  it("signals a member of the child's process group individually when the group request is refused", async () => {
    const { child, marker, grandchild } = await startChild({ sameGroup: true });
    const kill = process.kill.bind(process);
    const targets = recordSignals();
    vi.spyOn(process, "kill").mockImplementation((target, signal) => {
      if (target !== -child.pid! || signal === 0) return kill(target, signal as NodeJS.Signals);
      throw Object.assign(new Error("operation not permitted"), { code: "EPERM" });
    });

    await expect(terminateProcessTree(child, marker)).rejects.toThrow(/operation not permitted/);

    expectStoppedIndividually(grandchild, targets);
  });

  it("signals a member of the process group of a child that already exited individually", async () => {
    const { child, marker, grandchild } = await startChild({ sameGroup: true, exitWhenStarted: true });
    await once(child, "exit");
    const targets = recordSignals();

    await terminateProcessTree(child, marker);

    expectStoppedIndividually(grandchild, targets);
  });

  it("stops a descendant in its own process group that outlives a child that already exited", async () => {
    const { child, marker, grandchild } = await startChild({ exitWhenStarted: true });
    expect(isAlive(grandchild)).toBe(true);

    await terminateProcessTree(child, marker);

    expect(isAlive(grandchild)).toBe(false);
  });
});

describe.skipIf(process.platform === "win32")("marked child fixture", () => {
  it("fails within its deadline when the pid file never appears", async () => {
    const missing = join(await makeTempDir(), "leaf.pid");
    const started = Date.now();

    expect(() => readPidSync(missing, 100)).toThrow(`No pid in ${missing}`);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("has stopped the child and its descendant once a test ends without stopping them", async () => {
    const fixtureStarted = expectStoppedAtRemoval();
    const { child, dir, grandchild } = await startChild();
    fixtureStarted(dir, [child.pid!, grandchild]);
  });

  it("has stopped an orphaned descendant with an unrecorded pid, but no process of another run", async () => {
    const marker = randomUUID();
    const other = await spawnMarkedChild("setInterval(() => {}, 1000)", `${marker}-other`, () => []);
    // Runs after the teardown of the run started below, but before that of the other run.
    onTestFinished(() => expect(isAlive(other.child.pid!)).toBe(true));
    const fixtureStarted = expectStoppedAtRemoval();
    // The cleanup does not know this file name.
    const { child, dir } = await spawnMarkedChild(childScript, marker, (dir) => [
      join(dir, "unrecorded.pid"),
      JSON.stringify({ exitWhenStarted: true }),
    ]);
    const orphan = await readPid(join(dir, "unrecorded.pid"));
    fixtureStarted(dir, [orphan]);
    await vi.waitFor(() => expect(child.exitCode).toBe(0), { timeout: 10_000 });
    expect(isAlive(orphan)).toBe(true);
  });
});

// On Linux the environment of every process can be read directly; the stand-in lets the `ps -E` path used on macOS run too.
describe.skipIf(process.platform !== "linux")("terminateProcessTree descendants where ps lists environments", () => {
  async function useStandInPs(listsEnvironments: boolean): Promise<void> {
    const dir = await makeTempDir();
    const lister = await writeFileIn(
      dir,
      "list-environments.cjs",
      `const { readdirSync, readFileSync } = require("node:fs");
for (const entry of readdirSync("/proc").filter((name) => /^\\d+$/.test(name))) {
  let environment = "";
  try { environment = readFileSync("/proc/" + entry + "/environ", "utf8"); } catch {}
  if (environment.includes("${RUN_MARKER_VARIABLE}=")) console.log(entry + " node " + environment.split("\\0").join(" "));
}
`,
    );
    const ps = await writeFileIn(
      dir,
      "ps",
      `#!/bin/sh
case " $* " in
  *" -E "*) ${listsEnvironments ? `exec "${process.execPath}" "${lister}"` : "exit 1"} ;;
esac
PATH="${process.env.PATH}" exec ps "$@"
`,
    );
    await chmod(ps, 0o755);
    vi.stubEnv("PATH", `${dir}${delimiter}${process.env.PATH}`);
  }

  // The liveness checks in the assertions stay on the real platform.
  async function terminateAsOnMacOs(child: ChildProcess, marker: string): Promise<void> {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { value: "darwin" });
    try {
      await terminateProcessTree(child, marker);
    } finally {
      Object.defineProperty(process, "platform", platform);
    }
  }

  afterEach(() => vi.unstubAllEnvs());

  it("finds and stops a descendant whose parent exited before cancellation", async () => {
    await useStandInPs(true);
    const { child, marker, grandchild } = await startChild({ exitWhenStarted: true });

    await terminateAsOnMacOs(child, marker);

    expect(isAlive(grandchild)).toBe(false);
  });

  it("reports unconfirmed cleanup when the environments cannot be listed", async () => {
    await useStandInPs(false);
    const { child, marker, grandchild } = await startChild();

    await expect(terminateAsOnMacOs(child, marker)).rejects.toThrow(/ps/);

    expect(isAlive(grandchild)).toBe(false);
  });
});
