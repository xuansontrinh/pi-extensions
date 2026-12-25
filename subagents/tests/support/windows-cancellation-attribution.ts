import type { ChildProcess, SpawnOptions } from "node:child_process";
import { existsSync, readdirSync, readFileSync, type Dirent } from "node:fs";
import { rm } from "node:fs/promises";
import { dirname, join, win32 } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, vi } from "vitest";
import { WINDOWS_LISTING_ARGS } from "../../src/process-ownership.js";
import { decodedScript } from "./cleanup-harness.js";
import { isAlive } from "./processes.js";
import type { StandIn } from "./run-agent.js";
import { makeTempDir, writeFileIn } from "./temp-dir.js";

const mode = process.env.WINDOWS_CANCELLATION_ATTRIBUTION ?? "shared";
const releaseAge = Number(mode);
const split = mode !== "shared";
beforeEach(() => {
  if (process.platform !== "win32" || (split && mode !== "split" && !/^(48|56|64|72)$/.test(mode))) {
    throw new Error("Native Windows attribution requires shared, split, or a supported release age.");
  }
});

const origin = performance.now();
const now = () => performance.now() - origin;
const tempKeys = ["TEMP", "TMP", "TMPDIR"];
const otherRoles = ["launcher", "job-helper", "termination-tool"] as const;
type Role = "listing" | (typeof otherRoles)[number];
const dirs: Partial<Record<Role, string>> = {};
const processes: Observed[] = [];
type Observed = {
  id: number;
  role: Role;
  child: ChildProcess;
  target?: number;
  startMs?: number;
  abortMs?: number;
  abortError?: boolean;
  exitMs?: number;
  closeMs?: number;
  code?: number | null;
  tempAsExpected: boolean;
};
let gate: { preload: string; outcomePrefix: string } | undefined;
let gatePipeError = false;
let finishedFile: string | undefined;
let childPid: number | undefined;
let childGoneAtLauncherExit = false;
let unclassified = 0;
let cancelMs: number | undefined;
let returnMs: number | undefined;
let resultMatches = false;
let release: { listingId: number; atMs: number } | undefined;
let assertion: { atMs: number; files: Dirent[] } | undefined;
let otherRolesAfterAssertion: { atMs: number; counts: ReturnType<typeof snapshot> } | undefined;

function observe(role: Role, child: ChildProcess, options?: SpawnOptions): Observed {
  const expectedTemp = split ? dirs[role] : dirs.listing;
  const env = Object.entries(options?.env ?? process.env);
  const tempAsExpected = tempKeys.every((key) => {
    const values = env.filter(([name]) => name.toUpperCase() === key);
    return values.length > 0 && values.every(([, value]) => value === expectedTemp);
  });
  const entry: Observed = { id: processes.length + 1, role, child, tempAsExpected };
  const signal = options?.signal;
  processes.push(entry);
  const aborted = () => (entry.abortMs = now());
  if (signal?.aborted) aborted();
  else signal?.addEventListener("abort", aborted, { once: true });
  if (signal)
    child.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ABORT_ERR") entry.abortError = true;
    });
  child.once("spawn", () => (entry.startMs = now()));
  child.once("exit", (code) => {
    entry.exitMs = now();
    entry.code = code;
    if (role === "launcher" && childPid !== undefined) childGoneAtLauncherExit = !isAlive(childPid);
  });
  child.once("close", () => {
    entry.closeMs = now();
    signal?.removeEventListener("abort", aborted);
  });
  return entry;
}

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const execFileAsync = promisify(actual.execFile);
  const observeListing = (child: ChildProcess, [command, args, options]: unknown[]) => {
    if (!finishedFile) return;
    if (
      typeof command !== "string" ||
      win32.basename(command).toLowerCase() !== "powershell.exe" ||
      !Array.isArray(args) ||
      args.length !== WINDOWS_LISTING_ARGS.length ||
      !WINDOWS_LISTING_ARGS.every((arg, index) => arg === args[index])
    ) {
      unclassified++;
      return;
    }
    observe("listing", child, options as SpawnOptions | undefined);
  };
  const execFile = Object.assign(
    (...args: unknown[]) => {
      const child: ChildProcess = Reflect.apply(actual.execFile, undefined, args);
      observeListing(child, args);
      return child;
    },
    {
      [promisify.custom]: (...args: unknown[]) => {
        const running: ReturnType<typeof execFileAsync> = Reflect.apply(execFileAsync, undefined, args);
        observeListing(running.child, args);
        return running;
      },
    },
  );
  const spawn = (command: string, args: string[], options: SpawnOptions = {}) => {
    if (!finishedFile) return actual.spawn(command, args, options);
    const executable = win32.basename(command).toLowerCase();
    const script = executable === "powershell.exe" ? decodedScript(args) : "";
    const role = /^(taskkill|taskkill\.exe)$/.test(executable)
      ? "termination-tool"
      : script.includes("PiLaunch]::Run(")
        ? "launcher"
        : script.includes("OpenJobObject") && script.includes("TerminateJobObject")
          ? "job-helper"
          : undefined;
    if (!role) {
      unclassified++;
      return actual.spawn(command, args, options);
    }
    const dir = dirs[role];
    let toolArgs = args;
    if (dir) {
      const env = Object.fromEntries(
        Object.entries(options.env ?? process.env).filter(([name]) => !tempKeys.includes(name.toUpperCase())),
      );
      options = { ...options, env: { ...env, TEMP: dir, TMP: dir, TMPDIR: dir } };
      if (role === "termination-tool" && gate) {
        const stdio = options.stdio ?? "pipe";
        options.stdio = ["pipe", ...(Array.isArray(stdio) ? stdio.slice(1) : [stdio, stdio])];
        options.env!.NODE_OPTIONS = `--import=${gate.preload} ${env.NODE_OPTIONS ?? ""}`;
        // If the preload defers exit, Node must not try to load /pid as its entry point.
        toolArgs = ["-e", "0", "--", ...args];
      }
    }
    const child = actual.spawn(command, toolArgs, options);
    const entry = observe(role, child, options);
    if (role === "termination-tool") {
      entry.target = Number(args[args.findIndex((arg) => arg.toLowerCase() === "/pid") + 1]);
      if (gate) child.stdin?.on("error", () => (gatePipeError = true));
    }
    return child;
  };
  return { ...actual, execFile, spawn };
});

vi.mock("./isolated-run.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./isolated-run.js")>();
  return {
    ...actual,
    async isolateTempDir() {
      // Create siblings before isolation; they must never appear in the directory the test asserts on.
      if (split) for (const role of otherRoles) dirs[role] = await makeTempDir();
      return (dirs.listing = await actual.isolateTempDir());
    },
  };
});

vi.mock("./run-agent.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./run-agent.js")>();
  return {
    ...actual,
    async cancelOnceReady(standIn: StandIn) {
      const marker = join(standIn.dir, "termination-finished");
      finishedFile = marker;
      if (Number.isFinite(releaseAge)) {
        const outcomePrefix = join(standIn.dir, "termination-gate-");
        const preload = await writeFileIn(
          standIn.dir,
          "gate-taskkill.mjs",
          `
import { writeFileSync } from "node:fs";
import { basename } from "node:path";
if (basename(process.execPath).toLowerCase() === "taskkill.exe") {
  const exit = process.exit.bind(process);
  process.exit = (code) => {
    const finish = (outcome) => {
      writeFileSync(${JSON.stringify(outcomePrefix)} + process.pid, outcome);
      exit(code);
    };
    const fallback = setTimeout(() => finish("fallback"), 750);
    process.stdin.once("end", () => { clearTimeout(fallback); finish("released"); });
    process.stdin.resume();
  };
}`,
        );
        gate = { preload: pathToFileURL(preload).href, outcomePrefix };
      }
      const { running, abort } = await actual.startUntilReady(standIn);
      childPid = (await standIn.readInvocation()).pid;
      cancelMs = now();
      abort();
      const guide = gate
        ? setInterval(() => {
            if (release || !existsSync(marker)) return;
            const listing = processes.findLast(
              ({ role, startMs, abortMs, exitMs }) =>
                role === "listing" && startMs !== undefined && abortMs === undefined && exitMs === undefined,
            );
            const tool = processes.find(({ role }) => role === "termination-tool");
            if (listing?.startMs === undefined || !tool?.child.stdin?.writable || tool.exitMs !== undefined) return;
            const atMs = now();
            const age = atMs - listing.startMs;
            if (age < releaseAge || age > 84) return;
            release = { listingId: listing.id, atMs };
            tool.child.stdin.end();
          }, 2)
        : undefined;
      try {
        const result = await running;
        returnMs = now();
        resultMatches = result.status === "failed" && (result.error?.includes("taskkill exited with code 1") ?? false);
        return result;
      } finally {
        clearInterval(guide);
      }
    },
  };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    readdir: async (...args: unknown[]) => {
      const entries: unknown = await Reflect.apply(actual.readdir, undefined, args);
      const [dir, options] = args as [unknown, { recursive?: boolean; withFileTypes?: boolean } | undefined];
      if (returnMs !== undefined && dir === dirs.listing && options?.recursive && options.withFileTypes) {
        assertion = { atMs: now(), files: entries as Dirent[] };
        if (split) otherRolesAfterAssertion = { atMs: now(), counts: snapshot(otherRoles) };
      }
      return entries;
    },
  };
});

function counts(dir: string, entries: Dirent[]) {
  const result = { policyScripts: 0, policyModules: 0, other: 0 };
  for (const entry of entries) {
    const ext =
      entry.isFile() &&
      entry.parentPath === dir &&
      /^__PSScriptPolicyTest_[^\\/]+\.(ps1|psm1)$/i.exec(entry.name)?.[1]?.toLowerCase();
    result[ext === "ps1" ? "policyScripts" : ext === "psm1" ? "policyModules" : "other"]++;
  }
  return result;
}

function snapshot(roles: readonly Role[]) {
  return Object.fromEntries(
    roles.flatMap((role) => {
      const dir = dirs[role];
      return dir ? ([[role, counts(dir, readdirSync(dir, { recursive: true, withFileTypes: true }))]] as const) : [];
    }),
  );
}

function summarize() {
  const launcher = processes.find(({ role }) => role === "launcher");
  const tool = processes.find(({ role }) => role === "termination-tool");
  const outcomeFile = gate && tool?.child.pid !== undefined ? `${gate.outcomePrefix}${tool.child.pid}` : undefined;
  const gateAcknowledgment = outcomeFile && existsSync(outcomeFile) ? readFileSync(outcomeFile, "utf8") : undefined;
  const gateOutcome = !gate
    ? undefined
    : gateAcknowledgment === "released" || gateAcknowledgment === "fallback"
      ? gateAcknowledgment
      : "unconfirmed";
  const abortedAtStop = processes.filter(
    ({ role, abortMs, exitMs }) =>
      role === "listing" &&
      abortMs !== undefined &&
      tool?.closeMs !== undefined &&
      tool.closeMs <= abortMs &&
      returnMs !== undefined &&
      abortMs <= returnMs &&
      (exitMs === undefined || abortMs <= exitMs),
  );
  const atAssertion = assertion && dirs.listing && counts(dirs.listing, assertion.files);
  const listingAfter =
    assertion && dirs.listing ? readdirSync(dirs.listing, { recursive: true, withFileTypes: true }) : undefined;
  const stillPresent = assertion?.files.filter((before) =>
    listingAfter?.some((after) => after.name === before.name && after.parentPath === before.parentPath),
  ).length;
  const terminationTargetsLauncher = tool?.target !== undefined && tool.target === launcher?.child.pid;
  const sequenceConfirmed = !!(
    resultMatches &&
    terminationTargetsLauncher &&
    finishedFile &&
    existsSync(finishedFile) &&
    childGoneAtLauncherExit &&
    cancelMs !== undefined &&
    tool?.startMs !== undefined &&
    cancelMs <= tool.startMs &&
    launcher?.exitMs !== undefined &&
    tool.exitMs !== undefined &&
    tool.startMs <= launcher.exitMs &&
    launcher.exitMs < tool.exitMs &&
    tool.code === 1 &&
    tool.closeMs !== undefined &&
    returnMs !== undefined &&
    tool.exitMs <= tool.closeMs &&
    tool.closeMs <= returnMs
  );
  return {
    mode,
    cancelMs,
    returnMs,
    sequenceConfirmed,
    childGoneAtLauncherExit,
    resultMatches,
    unclassified,
    release,
    gateOutcome,
    gatePipeError,
    terminationTargetsLauncher,
    assertionMs: assertion?.atMs,
    atAssertion,
    otherRolesAfterAssertion,
    policyPair:
      !!atAssertion && atAssertion.policyScripts === 1 && atAssertion.policyModules === 1 && atAssertion.other === 0,
    processes: processes.map(({ id, role, startMs, abortMs, abortError, exitMs, closeMs, code, tempAsExpected }) => ({
      id,
      role,
      startMs,
      abortMs,
      abortAgeMs: abortMs !== undefined && startMs !== undefined ? abortMs - startMs : undefined,
      abortError,
      exitMs,
      closeMs,
      code,
      tempAsExpected,
    })),
    ownershipStopListingIds: abortedAtStop.map(({ id }) => id),
    guidedWindowMatched:
      gateOutcome === "released" &&
      !gatePipeError &&
      abortedAtStop.some(({ id, abortMs, startMs, abortError }) => {
        if (id !== release?.listingId || !abortError || startMs === undefined || abortMs === undefined) return false;
        const age = abortMs - startMs;
        return age >= 56 && age <= 84;
      }),
    followupMs: assertion && now(),
    followup: listingAfter && dirs.listing && { listing: counts(dirs.listing, listingAfter), ...snapshot(otherRoles) },
    stillPresent,
  };
}

export type AttributionReport = ReturnType<typeof summarize> & { cleanupAssertionFailed: boolean };

afterEach(async ({ task }) => {
  const error = task.result?.errors?.[0];
  const cleanupAssertionFailed = !!(
    assertion?.files.length &&
    error?.name === "AssertionError" &&
    error.expected === "[]" &&
    assertion.files.every(({ name }) => error.actual?.includes(name))
  );
  if (assertion && finishedFile) {
    // The test already confirmed the child exited; teardown must not signal a re-used PID after the follow-up.
    await rm(join(dirname(finishedFile), "pi.pid"), { force: true });
    await delay(500);
  }
  const report: AttributionReport = { ...summarize(), cleanupAssertionFailed };
  Object.assign(task.meta, { cancellationAttribution: report });
});
