import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { promisify } from "node:util";
import { vi, type Mock } from "vitest";
import { runAgent } from "../../src/runner.js";
import type { AgentDefinition } from "../../src/types.js";

export interface ChildProcessMocks {
  execFile: Mock;
  spawn: Mock;
}

type ListedProcess = [pid: number, ppid: number, started: number];
type RunResult = Awaited<ReturnType<typeof runAgent>>;
export type LauncherKill = "stops" | "refused" | "ignored";

interface Launcher {
  child: ChildProcess & { stdin: PassThrough; stdout: PassThrough; stderr: PassThrough; kill: Mock };
  close: () => void;
}

export const marker = "run";
const launcherPid = 200;

const agent: AgentDefinition = { name: "a", description: "", instructions: "", source: "global", filePath: "/a.md" };
const isPowerShell = (command: string) => command.endsWith("powershell.exe");

export const decodedScript = (args: string[]) => Buffer.from(args.at(-1) ?? "", "base64").toString("utf16le");

/**
 * Stands in for Windows: the platform, the process listing, taskkill and the PowerShell job helper. The helper reads
 * whole lines. It answers an exact `members` line with the pids in the job and only an exact `terminate` line ends
 * every member, answered `terminated`. It rejects any other line with an `error` reply and no effect. It never exits on
 * `kill()`: a refused kill leaves it running until its input ends.
 */
export function createWindowsHost({ execFile, spawn }: ChildProcessMocks) {
  const realPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const delayed: (() => void)[] = [];
  const launchers: Launcher[] = [];
  let launcherClose: (() => void) | undefined;

  function launcher(kill: LauncherKill = "ignored"): Launcher {
    const child = Object.assign(new EventEmitter(), {
      pid: launcherPid,
      exitCode: null as number | null,
      signalCode: null,
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: vi.fn(),
      unref: vi.fn(),
    });
    setImmediate(() => child.emit("spawn"));
    const close = () => {
      if (child.exitCode !== null) return;
      child.exitCode = 0;
      child.emit("exit", 0, null);
      child.stdout.end();
      child.stderr.end();
      setImmediate(() => child.emit("close", 0, null));
    };
    child.kill.mockImplementation(() => {
      if (kill === "stops") close();
      if (kill === "refused") {
        setImmediate(() => child.emit("error", Object.assign(new Error("kill EPERM"), { code: "EPERM" })));
        return false;
      }
      return true;
    });
    launcherClose = close;
    const started = { child: child as unknown as Launcher["child"], close };
    launchers.push(started);
    return started;
  }

  const host = {
    launcher,
    listing: [] as ListedProcess[],
    jobMembers: [] as number[],
    /** `taskkill <pid>` and `job terminate`, in the order they happened. */
    calls: [] as string[],
    helpers: [] as { requests: string[]; rejected: string[]; ended: boolean; killAttempts: number }[],
    /** `ready` holds back the helper's handshake and, with it, every answer. */
    stall: { listing: false, taskkill: false, helper: false, ready: false },
    listingFails: false,
    failTaskkill: false,
    refuseJobTermination: false,
    beforeTaskkill: (_pid: number): void => {},

    list(...entries: ListedProcess[]) {
      host.listing = entries;
    },

    holdNextListing() {
      const child = Object.assign(new EventEmitter(), { pid: 400 });
      execFile.mockImplementationOnce((_file, _args, { signal }, callback) => {
        signal.addEventListener(
          "abort",
          () => callback(Object.assign(new Error("The operation was aborted"), { code: "ABORT_ERR" })),
          { once: true },
        );
        return child;
      });
      return child;
    },

    /** Signals sent through process.kill, which Windows has no use for. */
    signals: () => vi.mocked(process.kill).mock.calls.filter(([, signal]) => signal !== 0),

    /** Every signal and every taskkill aimed at a process other than the launcher. */
    memberKills: () => [
      ...host.signals().map(([pid]) => `signal ${pid}`),
      ...host.calls.filter((call) => call.startsWith("taskkill ") && call !== `taskkill ${launcherPid}`),
    ],

    /** Completes every operation held back by `stall`. */
    releaseDelayed() {
      for (const finish of delayed.splice(0)) finish();
    },

    /** Everything cleanup can still start: spawns, listings, helper requests, signals and kill attempts. */
    requestCounts: () => ({
      spawns: spawn.mock.calls.length,
      listings: execFile.mock.calls.length,
      helperRequests: host.helpers.map(({ requests, rejected }) => requests.length + rejected.length),
      helperKills: host.helpers.map(({ killAttempts }) => killAttempts),
      launcherKills: launchers.map(({ child }) => child.kill.mock.calls.length),
      signals: host.signals().length,
      calls: host.calls.length,
    }),

    startRun(started: Launcher) {
      spawn.mockImplementation((command: string, args: string[]) =>
        isPowerShell(command) && decodedScript(args).includes("PiLaunch") ? started.child : spawnTool(command, args),
      );
      const controller = new AbortController();
      const running = runAgent({
        agent,
        task: "t",
        resolved: { model: undefined, thinkingLevel: undefined, tools: [] },
        cwd: ".",
        signal: controller.signal,
        pi: { command: "pi", args: [] },
      });
      const run = { running, result: undefined as RunResult | undefined, cancel: () => controller.abort() };
      void running.then((result) => (run.result = result));
      return run;
    },

    restore() {
      vi.useRealTimers();
      Object.defineProperty(process, "platform", realPlatform);
      vi.mocked(process.kill).mockRestore();
      Reflect.deleteProperty(execFile, promisify.custom);
      vi.clearAllMocks();
    },
  };

  function endJobMembers() {
    host.calls.push("job terminate");
    host.listing = host.listing.filter(([pid]) => !host.jobMembers.includes(pid));
    host.jobMembers = [];
  }

  function fakeHelper() {
    const stdout = new PassThrough();
    const emitter = new EventEmitter();
    const state = { requests: [] as string[], rejected: [] as string[], ended: false, killAttempts: 0 };
    let pending = "";
    host.helpers.push(state);
    if (!host.stall.ready) setImmediate(() => stdout.write("ready\n"));

    function answer(request: string) {
      if (request === "members" || request === "terminate") state.requests.push(request);
      else state.rejected.push(request);
      if (host.stall.ready) return;
      const reply = () => {
        if (request === "members") return stdout.write(`pids ${host.jobMembers.join(" ")}\n`);
        if (request !== "terminate") return stdout.write(`error unknown request ${request}\n`);
        if (host.refuseJobTermination) return stdout.write("error TerminateJobObject failed with error 5\n");
        endJobMembers();
        return stdout.write("terminated\n");
      };
      if (host.stall.helper) delayed.push(reply);
      else setImmediate(reply);
    }

    return Object.assign(emitter, {
      stdout,
      stdin: Object.assign(new EventEmitter(), {
        write(chunk: string) {
          pending += chunk;
          for (let end = pending.indexOf("\n"); end >= 0; end = pending.indexOf("\n")) {
            const line = pending.slice(0, end).replace(/\r$/, "");
            pending = pending.slice(end + 1);
            answer(line);
          }
          return true;
        },
        end() {
          state.ended = true;
          if (pending) state.rejected.push(pending);
          pending = "";
        },
      }),
      kill() {
        state.killAttempts++;
        return false;
      },
    });
  }

  function spawnTool(command: string, args: string[]) {
    if (isPowerShell(command)) return fakeHelper();
    const pid = Number(args[1]);
    host.calls.push(`taskkill ${pid}`);
    host.beforeTaskkill(pid);
    const killer = new EventEmitter();
    const stops = !host.failTaskkill;
    const finish = () => {
      if (stops) {
        host.listing = host.listing.filter(([listed]) => listed !== pid);
        host.jobMembers = host.jobMembers.filter((member) => member !== pid);
        if (pid === launcherPid) launcherClose?.();
      }
      killer.emit("close", stops ? 0 : 1);
    };
    if (host.stall.taskkill) delayed.push(finish);
    else setImmediate(finish);
    return killer;
  }

  Object.defineProperty(process, "platform", { value: "win32" });
  vi.spyOn(process, "kill").mockReturnValue(true);
  execFile.mockImplementation((_file, _args, _options, callback) => {
    const answer = () =>
      host.listingFails
        ? callback(new Error("listing unavailable"))
        : callback(null, { stdout: host.listing.map((entry) => entry.join(" ")).join("\r\n") });
    if (host.stall.listing) delayed.push(answer);
    else answer();
  });
  // Without execFile's custom promisifier, the mock would lose the child before callers can listen for close.
  Object.assign(execFile, {
    [promisify.custom]: (...args: unknown[]) => {
      let child: unknown;
      const result = new Promise((resolve, reject) => {
        child = execFile(...args, (error: Error | null, output: { stdout: string }) =>
          error ? reject(error) : resolve(output),
        );
      });
      return Object.assign(result, { child });
    },
  });
  spawn.mockImplementation(spawnTool);
  return host;
}

export type WindowsHost = ReturnType<typeof createWindowsHost>;
