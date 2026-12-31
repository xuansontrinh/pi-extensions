import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { expect, it, onTestFinished, vi } from "vitest";
import { readConfig, saveConfig } from "../src/config.js";
import * as processOwnership from "../src/process-ownership.js";
import { delegationHome } from "./support/delegation.js";
import { gate } from "./support/display.js";
import { settingsOf } from "./support/history.js";
import {
  CANCEL_LIMIT_MS,
  hangingAfter,
  ownershipPi,
  partialResult,
  refuseTermination,
  startUnrelatedProcess,
  suiteTimeout,
} from "./support/ownership.js";
import { blockFor, expectGone, isAlive, readPid, stopOnFinish } from "./support/processes.js";
import { patient } from "./support/readiness.js";
import {
  approvalDialog,
  expectReceipt,
  heldCommand,
  shellCommand,
  shellHome,
  shellSession,
} from "./support/shell-session.js";
import { within } from "./support/task-lifecycle.js";
import { withPendingWork } from "./support/temp-dir.js";

it.each([{}, { commands: { managePiBash: true, permission: "ask" } }, { commands: { permission: "allow" } }])(
  "defaults to Off and manual backgrounding with %j",
  suiteTimeout,
  async (settings) => {
    const home = Object.keys(settings).length ? await shellHome(settings) : await delegationHome();
    const file = settingsOf(home.agentDir);
    const before = Object.keys(settings).length ? await readFile(file, "utf8") : undefined;
    const config = await readConfig(home);
    const confirm = vi.fn(async () => false);
    const { command, lifecycle } = await shellSession(home, { after: [approvalDialog(confirm)] });

    expect(await command("bash", { command: "printf native" }, "native")).toMatchObject({
      isError: false,
      text: "native",
    });
    expect(await command("taskcrew_command", { command: "printf denied > unauthorized" }, "off")).toMatchObject({
      isError: true,
    });
    expect(lifecycle.inspect(1)).toBeUndefined();
    expect(confirm).not.toHaveBeenCalled();
    await expect(readFile(join(home.cwd, "unauthorized"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(config.commands).toEqual({ enabled: false, autoBackgroundSeconds: "off" });
    if (before === undefined) await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" });
    else await expect(readFile(file, "utf8")).resolves.toBe(before);
  },
);

it.each(["true", 1, null, {}, "on"])("does not coerce %j to managed command enablement", async (enabled) => {
  const home = await shellHome({ commands: { enabled, autoBackgroundSeconds: 30 } });
  await readConfig(home).then(
    (config) => expect(config.commands).toMatchObject({ enabled: false, autoBackgroundSeconds: 30 }),
    (error: unknown) => expect(error).toHaveProperty("message", expect.stringContaining("enabled")),
  );
});

it("reads trusted On with no delay and can save the delay independently", suiteTimeout, async () => {
  const home = await shellHome();
  await expect(readConfig(home)).resolves.toMatchObject({ commands: { enabled: true, autoBackgroundSeconds: "off" } });
  await saveConfig({ ...home, change: { commands: { autoBackgroundSeconds: 30 } } });
  await expect(readConfig(home)).resolves.toMatchObject({ commands: { enabled: true, autoBackgroundSeconds: 30 } });
  const off = await shellHome({ commands: { autoBackgroundSeconds: 30 } });
  await expect(readConfig(off)).resolves.toMatchObject({ commands: { enabled: false, autoBackgroundSeconds: 30 } });
});

it.each([0, -1, 1.5, "3", true])(
  "does not enable automatic backgrounding for invalid delay %j",
  suiteTimeout,
  async (autoBackgroundSeconds) => {
    const home = await shellHome({ commands: { enabled: true, autoBackgroundSeconds } });

    await readConfig(home).then(
      (config) => expect(config.commands).toMatchObject({ enabled: true, autoBackgroundSeconds: "off" }),
      (error: unknown) => expect(error).toHaveProperty("message", expect.stringContaining("autoBackgroundSeconds")),
    );
  },
);

it.each([1, 3])(
  "counts the %i-second auto-background delay from execution, not a pending Pi hook, and keeps the original timeout",
  suiteTimeout,
  async (delay) => {
    const home = await shellHome({ commands: { enabled: true, autoBackgroundSeconds: delay } });
    const timeout = delay + 2;
    const approved = gate();
    const requested = gate();
    const hook: ExtensionFactory = (pi) => {
      pi.on("tool_call", async ({ toolName, input }) => {
        if (toolName === "taskcrew_command" && String(input.command).includes("auto.started")) {
          requested.open();
          await approved.opened;
        }
      });
    };
    const { command, lifecycle, result, results, startCommand } = await shellSession(home, { after: [hook] });
    const detached = heldCommand(home.cwd, "detached", "console.log('already detached');");
    const long = shellCommand(
      "-e",
      `const fs = require('node:fs');
fs.writeFileSync('auto.started', '');
console.log('before deadline');
setTimeout(() => fs.writeFileSync('past-original-deadline', ''), ${timeout * 1000 + 500});
setTimeout(() => {}, 12000);`,
    );

    await withPendingWork(async (track) => {
      expect(await command("taskcrew_command", { command: "printf quick" }, "quick")).toMatchObject({
        isError: false,
        text: expect.stringContaining("quick"),
      });
      const detachedTurn = startCommand(
        track,
        "taskcrew_command",
        { command: detached.command, background: true },
        "detached",
        detached.release,
      );
      expectReceipt(await result("detached"), 2);
      await within(detachedTurn, "the parent reply with the command detached");
      const turn = startCommand(track, "taskcrew_command", { command: long, timeout }, "automatic", approved.open);
      await within(Promise.race([requested.opened, turn]), "the pending Pi hook");
      expect(results.map(({ toolCallId }) => toolCallId)).toEqual(["quick", "detached"]);

      await sleep(delay * 1000 + 100);

      expect(results.map(({ toolCallId }) => toolCallId)).toEqual(["quick", "detached"]);
      await expect(readFile(join(home.cwd, "auto.started"))).rejects.toMatchObject({ code: "ENOENT" });
      expect(lifecycle.move(3)).toBe(false);
      approved.open();
      const startedAt = await vi.waitFor(() => {
        const task = lifecycle.inspect(3);
        expect(task).toMatchObject({ status: "running", mode: "foreground", startedAt: expect.any(Number) });
        return task!.startedAt!;
      }, patient);
      expectReceipt(await result("automatic"), 3);
      const waited = Date.now() - startedAt;
      expect(waited).toBeGreaterThanOrEqual(delay * 1000 - 50);
      expect(waited).toBeLessThan((delay + 1.5) * 1000);
      expect(lifecycle.inspect(3)).toMatchObject({ mode: "background", status: "running" });
      expect(lifecycle.move(3)).toBe(false);
      expect(lifecycle.inspect(1)).toMatchObject({ mode: "foreground", status: "completed" });
      expect(lifecycle.inspect(2)).toMatchObject({ mode: "background", status: "running" });
      expect(lifecycle.move(1)).toBe(false);
      expect(lifecycle.move(2)).toBe(false);
      expect(results.map(({ toolCallId }) => toolCallId)).toEqual(["quick", "detached", "automatic"]);
      const final = track(within(lifecycle.wait(3), "the original execution deadline"), () => lifecycle.cancel(3));
      expect(await final).toMatchObject({
        status: "failed",
        error: expect.stringMatching(/timed?\s*out/i),
        partialOutput: expect.stringContaining("before deadline"),
      });
      await expect(readFile(join(home.cwd, "past-original-deadline"))).rejects.toMatchObject({ code: "ENOENT" });
      const detachedFinal = track(within(lifecycle.wait(2), "the already detached command result"), detached.release);
      await detached.release();
      expect(await detachedFinal).toMatchObject({
        status: "completed",
        output: expect.stringContaining("already detached"),
      });
    });
  },
);

it("does not spend the auto-background delay on pre-launch ownership setup", suiteTimeout, async () => {
  const home = await shellHome({ commands: { enabled: true, autoBackgroundSeconds: 1 } });
  const pi = await shellSession(home);
  const work = heldCommand(home.cwd, "startup", "console.log('Execution started');");
  const launch = processOwnership.ownedLaunch;
  let setupFinished = 0;
  const setup = vi.spyOn(processOwnership, "ownedLaunch").mockImplementationOnce((...args) => {
    blockFor(1_100);
    const owned = launch(...args);
    setupFinished = performance.now();
    return owned;
  });
  onTestFinished(() => void setup.mockRestore());

  await withPendingWork(async (track) => {
    const turn = pi.startCommand(track, "taskcrew_command", { command: work.command }, "startup", work.release);
    const task = expectReceipt(await pi.result("startup"));
    expect(setup).toHaveBeenCalled();
    expect(performance.now() - setupFinished).toBeGreaterThanOrEqual(950);
    expect(pi.lifecycle.inspect(task)).toMatchObject({ mode: "background", status: "running" });
    await vi.waitFor(() => expect(pi.lifecycle.inspect(task)?.output).toContain("Execution started"), patient);
    await within(turn, "the parent reply after auto-backgrounding");
    await work.release();
    await expect(within(pi.lifecycle.wait(task), "the command finishing")).resolves.toMatchObject({
      status: "completed",
    });
  });
});

it("preserves the original execution deadline across a manual foreground move", suiteTimeout, async () => {
  const home = await shellHome();
  const { lifecycle, results, result, startCommand } = await shellSession(home);
  const command = shellCommand(
    "-e",
    `
    const fs = require('node:fs');
    setTimeout(() => console.log('ready for move'), 1200);
    setTimeout(() => fs.writeFileSync('late-effect', ''), 3300);
    setTimeout(() => {}, 8000);`,
  );

  await withPendingWork(async (track) => {
    const turn = startCommand(track, "taskcrew_command", { command, timeout: 3 }, "manual-timeout", () =>
      lifecycle.shutdown(),
    );
    await vi.waitFor(() => expect(lifecycle.inspect(1)?.output).toContain("ready for move"), patient);
    expect(results).toHaveLength(0);
    expect(lifecycle.move(1)).toBe(true);
    expectReceipt(await result("manual-timeout"), 1);
    await within(turn, "the parent reply before the timeout");
    const final = track(within(lifecycle.wait(1), "the original execution timeout"), () => lifecycle.shutdown());
    expect(await final).toMatchObject({
      status: "failed",
      error: expect.stringMatching(/timed?\s*out/i),
      partialOutput: expect.stringContaining("ready for move"),
    });
    await expect(readFile(join(home.cwd, "late-effect"))).rejects.toMatchObject({ code: "ENOENT" });
  });
});

it(
  "cancels the owned command and its descendant promptly, retains output, and lets the Pi parent exit naturally",
  suiteTimeout,
  async () => {
    const home = await shellHome();
    const scenario = await ownershipPi(hangingAfter({ holder: { hold: true } }));
    const unrelated = await readPid(await startUnrelatedProcess());
    const fixture = fileURLToPath(new URL("./fixtures/managed-command-cancellation.mjs", import.meta.url));
    const parent = stopOnFinish(
      spawn(
        process.execPath,
        [
          fixture,
          home.cwd,
          home.agentDir,
          `exec ${shellCommand(...scenario.pi.args)}`,
          scenario.readyFile,
          partialResult.partialOutput,
          String(CANCEL_LIMIT_MS),
        ],
        { stdio: ["ignore", "pipe", "inherit"], env: { ...process.env, PI_OFFLINE: "1" } },
      ),
    );
    let output = "";
    parent.stdout!.setEncoding("utf8").on("data", (text) => {
      output += text;
    });
    expect(await once(parent, "close", { signal: AbortSignal.timeout(CANCEL_LIMIT_MS + 8_000) })).toEqual([0, null]);
    expect(JSON.parse(output)).toMatchObject({
      status: "cancelled",
      partialOutput: expect.stringContaining(partialResult.partialOutput),
    });
    for (const name of ["pi.pid", "leaf.pid"]) await expectGone(await readPid(join(scenario.dir, name)));
    expect(isAlive(unrelated)).toBe(true);
  },
);

it(
  "reports failed with partial output when termination of an owned process cannot be confirmed (simulated)",
  suiteTimeout,
  async () => {
    const home = await shellHome();
    const scenario = await ownershipPi(hangingAfter({ holder: { hold: true, ignoreTerm: true } }));
    await refuseTermination(scenario);
    onTestFinished(() => {
      vi.restoreAllMocks();
    });
    const { lifecycle, result, startCommand } = await shellSession(home);

    await withPendingWork(async (track) => {
      startCommand(
        track,
        "taskcrew_command",
        { command: `exec ${shellCommand(...scenario.pi.args)}`, background: true },
        "unconfirmed",
        () => lifecycle.shutdown(),
      );
      const number = expectReceipt(await result("unconfirmed"), 1);
      await readPid(scenario.leafPidFile);
      await vi.waitFor(() => {
        expect(lifecycle.inspect(number)?.output).toContain(partialResult.partialOutput);
      }, patient);
      const started = performance.now();
      lifecycle.cancel(number);
      const final = track(within(lifecycle.wait(number), "the unconfirmed cancellation result"), () =>
        lifecycle.shutdown(),
      );

      expect(await final).toMatchObject({
        status: "failed",
        partialOutput: expect.stringContaining(partialResult.partialOutput),
        error: expect.stringMatching(/may still be running|unconfirmed|could not (?:stop|confirm)/i),
      });
      expect(performance.now() - started).toBeLessThan(CANCEL_LIMIT_MS);
    });
  },
);
