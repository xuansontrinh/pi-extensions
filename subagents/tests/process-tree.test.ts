import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, rm } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { terminateProcessTree } from "../src/process-tree.js";
import {
  expectGone,
  expectStoppedAtRemoval,
  readPid,
  recordSignals,
  stopOnFinish,
  track,
} from "./support/processes.js";
import { startTree } from "./support/spawn-tree.js";
import { makeTempDir, writeFileIn } from "./support/temp-dir.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("terminateProcessTree", () => {
  it.each([
    ["in its own process group", []],
    ["in the same process group", ["--same-group"]],
  ])("ends the child and a shell command running %s", async (_name, extraArgs) => {
    const { child, shell, leaf } = await startTree(extraArgs);
    const exited = once(child, "exit");

    await terminateProcessTree(child);

    await exited;
    await expectGone(shell);
    await expectGone(leaf);
  });

  it("resolves for a child that has already exited", async () => {
    const child = stopOnFinish(spawn(process.execPath, ["-e", ""], { stdio: "ignore" }));
    await once(child, "exit");

    await expect(terminateProcessTree(child)).resolves.toBeUndefined();
  });
});

describe.skipIf(process.platform === "win32")("terminateProcessTree signal targets", () => {
  it("asks only detached descendants individually next to members of the child's process group", async () => {
    const { child, dir, shell, leaf } = await startTree(["--mixed-groups"]);
    const detached = [await readPid(join(dir, "detached/shell.pid")), await readPid(join(dir, "detached/leaf.pid"))];
    const targets = recordSignals();

    await terminateProcessTree(child);

    expect(targets("SIGTERM").sort()).toEqual([-child.pid!, ...detached].sort());
    for (const pid of [child.pid!, shell, leaf, ...detached]) await expectGone(pid);
  });

  it("asks every descendant individually when the child leads no process group", async () => {
    const { child, shell, leaf } = await startTree(["--same-group"], false);
    const targets = recordSignals();

    await terminateProcessTree(child);

    expect(targets("SIGTERM")).toEqual(expect.arrayContaining([shell, leaf]));
    for (const pid of [child.pid!, shell, leaf]) await expectGone(pid);
  });

  it.each([
    ["a dash", "-"],
    ["nothing", ""],
    ["an invalid value", "?"],
  ])("still recognizes a process and asks it individually when ps shows %s as its group", async (_name, group) => {
    const { child, leaf } = await startTree(["--same-group"]);
    const owned = track(child);
    expect(await owned.refresh()).toContain(leaf);
    // Simulated: no real ps has been seen to list a process this way.
    const dir = await makeTempDir();
    const ps = await writeFileIn(
      dir,
      "ps",
      `#!/bin/sh
PATH="${process.env.PATH}"
ps "$@" | awk '$1 == ${leaf} { sub(/ ${child.pid}( |$)/, " ${group} ") } 1'
`,
    );
    await chmod(ps, 0o755);
    vi.stubEnv("PATH", `${dir}${delimiter}${process.env.PATH}`);
    const targets = recordSignals();

    expect(await owned.refresh()).toContain(leaf);
    await terminateProcessTree(child, undefined, owned);

    expect(targets("SIGTERM").sort()).toEqual([-child.pid!, leaf].sort());
    await expectGone(leaf);
  });
});

describe("startTree", () => {
  // Only Unix can find a descendant whose pid was never recorded.
  const cases = process.platform === "win32" ? ["recorded"] : ["recorded", "unrecorded"];

  it.each(cases)("has stopped the child and its descendants with %s pids once a test ends", async (pids) => {
    const fixtureStarted = expectStoppedAtRemoval();
    const { child, dir, shell, leaf } = await startTree();
    fixtureStarted(dir, [child.pid!, shell, leaf]);
    if (pids === "unrecorded") for (const file of ["shell.pid", "leaf.pid"]) await rm(join(dir, file));
  });
});
