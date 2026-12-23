import type { ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { chmod } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RUN_MARKER_VARIABLE } from "../src/process-ownership.js";
import { terminateProcessTree } from "../src/process-tree.js";
import { spawnMarkedChild } from "./support/marked-child.js";
import { isAlive, readPid } from "./support/processes.js";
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
  const [pidFile, exitWhenStarted] = process.argv.slice(1);
  spawn(process.execPath, ["-e", ${JSON.stringify(grandchildScript)}, pidFile], { detached: true, stdio: "ignore" }).unref();
  setInterval(() => { if (exitWhenStarted === "yes" && existsSync(pidFile)) process.exit(); }, 5);
`;

const blockFor = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

async function startChild(exitWhenStarted: boolean) {
  const marker = "test-run";
  const { child, dir } = await spawnMarkedChild(childScript, marker, (dir) => [
    join(dir, "leaf.pid"),
    exitWhenStarted ? "yes" : "no",
  ]);
  const pidFile = join(dir, "leaf.pid");
  if (!exitWhenStarted) return { child, marker, grandchild: await readPid(pidFile) };

  // The child exits without the event loop noticing, as when it ends just as cancellation begins.
  while (!existsSync(pidFile) || readFileSync(pidFile, "utf8") === "") blockFor(5);
  blockFor(300);
  return { child, marker, grandchild: Number(readFileSync(pidFile, "utf8")) };
}

describe.skipIf(process.platform === "win32")("terminateProcessTree descendants", () => {
  afterEach(() => vi.restoreAllMocks());

  it("asks the child to stop only once, and a descendant in its own process group individually", async () => {
    const { child, marker, grandchild } = await startChild(false);
    const kill = vi.spyOn(process, "kill");

    await terminateProcessTree(child, marker);

    const asked = kill.mock.calls.filter(([, signal]) => signal === "SIGTERM").map(([target]) => target);
    expect(asked).toEqual([-child.pid!, grandchild]);
  });

  it("has stopped a descendant that ignores SIGTERM by the time it resolves", async () => {
    const { child, marker, grandchild } = await startChild(false);

    await terminateProcessTree(child, marker);

    expect(isAlive(grandchild)).toBe(false);
  });

  it("stops a descendant in its own process group that outlives a child that already exited", async () => {
    const { child, marker, grandchild } = await startChild(true);
    expect(isAlive(grandchild)).toBe(true);

    await terminateProcessTree(child, marker);

    expect(isAlive(grandchild)).toBe(false);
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
    const { child, marker, grandchild } = await startChild(true);

    await terminateAsOnMacOs(child, marker);

    expect(isAlive(grandchild)).toBe(false);
  });

  it("reports unconfirmed cleanup when the environments cannot be listed", async () => {
    await useStandInPs(false);
    const { child, marker, grandchild } = await startChild(false);

    await expect(terminateAsOnMacOs(child, marker)).rejects.toThrow(/ps/);

    expect(isAlive(grandchild)).toBe(false);
  });
});
