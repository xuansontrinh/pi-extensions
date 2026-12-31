import { execFile, spawn, type ChildProcess, type PromiseWithChild } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { win32 } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { claimScratch, leaseOf, removeScratch, scratchDirectory, type Scratch } from "./windows-scratch-lease.js";

/** The one deadline of a cancellation: every inspection, termination, confirmation and channel release uses what remains of it. */
export const BUDGET_MS = 8000;
const POLL_MS = 250;
const JOB_STARTUP_MS = 30_000;
const JOB_REQUEST_MS = 5000;
const JOB_CONFIRM_MS = 3000;
const JOB_CONFIRM_POLL_MS = 20;
/** How long the job helper may take to exit by itself once its input has ended. */
const HELPER_EXIT_MS = 1500;
/** Stops a listing or termination tool that stalls, so that it cannot outlive the run. */
export const TOOL_TIMEOUT = { timeout: 5000, killSignal: "SIGKILL" } as const;
/** `ps` derives start times from the boot time, which can shift by a second between listings. */
const PS_START_TOLERANCE_MS = 2000;

/** Set in the child's environment so descendants that outlived their parent can be found (Linux, macOS). */
export const RUN_MARKER_VARIABLE = "PI_SUBAGENTS_RUN";
const COMMAND_LINE_VARIABLE = "PI_SUBAGENTS_COMMAND_LINE";
/** Carries the parent's PSModulePath past PowerShell, which rewrites it on startup. Absent when the parent has none. */
const MODULE_PATH_VARIABLE = "PI_SUBAGENTS_PSMODULEPATH";
/** The Windows launcher exits with this code when it could not start the command; the command itself never does. */
const LAUNCH_FAILED_EXIT_CODE = 0x4c4e4348;

export const WINDOWS_LISTING_ARGS = [
  "-NoProfile",
  "-NonInteractive",
  "-Command",
  "Get-CimInstance Win32_Process | ForEach-Object { '{0} {1} {2}' -f $_.ProcessId, $_.ParentProcessId, [long]($_.CreationDate.Ticks / 10000) }",
] as const;

export const isRunning = (child: ChildProcess) => child.exitCode === null && child.signalCode === null;

/** Absolute, so that a PATH without PowerShell cannot stop the launcher or the listing from starting. */
export const powershellPath = () =>
  win32.join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");

export const errorCode = (error: unknown) => (error as NodeJS.ErrnoException).code;

const NEVER_ABORTED = new AbortController().signal;

/** Settles with the operation, or rejects once the signal aborts, so an operation that never answers holds no caller. */
export function until<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    if (signal.aborted) onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    operation.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

/** A signal that aborts with `parent` or after `ms`, and the call that releases its timer. */
export function within(parent: AbortSignal, ms: number): { signal: AbortSignal; release: () => void } {
  const controller = new AbortController();
  const expire = () => controller.abort(new Error(`did not finish within ${ms} ms`));
  const forward = () => controller.abort(parent.reason);
  if (parent.aborted) forward();
  const timer = setTimeout(expire, ms);
  parent.addEventListener("abort", forward, { once: true });
  return {
    signal: controller.signal,
    release() {
      clearTimeout(timer);
      parent.removeEventListener("abort", forward);
    },
  };
}

interface Listed {
  ppid: number;
  /** Tells a process from a later one that reuses its pid. */
  started: number;
  /** NaN when the listing shows no valid one, as always on Windows, which has no process groups. */
  pgid: number;
}

function startListing(windows: boolean, signal: AbortSignal, directory?: string) {
  const env: NodeJS.ProcessEnv = { ...process.env, LC_ALL: "C" };
  if (directory !== undefined) {
    // An interrupted PowerShell can leave policy-test files created before its command starts.
    for (const key of Object.keys(env)) if (/^(?:TEMP|TMP|TMPDIR)$/i.test(key)) delete env[key];
    Object.assign(env, { TEMP: directory, TMP: directory, TMPDIR: directory });
  }
  const lease = directory === undefined ? undefined : openSync(leaseOf(directory), "r");
  let listing: PromiseWithChild<{ stdout: string; stderr: string }> | undefined;
  try {
    listing = promisify(execFile)(
      windows ? powershellPath() : "ps",
      windows ? WINDOWS_LISTING_ARGS : ["-A", "-o", "pid=,ppid=,lstart=,pgid="],
      { maxBuffer: 64 * 1024 * 1024, windowsHide: true, env, signal, ...TOOL_TIMEOUT },
    );
    return listing;
  } finally {
    // Abort can settle the command's promise before the process has stopped using the directory.
    if (lease !== undefined) {
      const child = listing?.child;
      if (child?.pid === undefined) closeSync(lease);
      else child.once("close", () => closeSync(lease));
    }
  }
}

async function listProcesses(signal: AbortSignal, directory?: string): Promise<Map<number, Listed>> {
  const windows = process.platform === "win32";
  const { stdout } = await until(startListing(windows, signal, directory), signal);
  // A Unix start time is always five words, so a missing group cannot take its year.
  const row = windows ? /^\s*(\d+)\s+(\d+)\s*(.*?)\s*$/ : /^\s*(\d+)\s+(\d+)\s+(\S+(?:\s+\S+){4})(?:\s+(\d+)\s*$)?/;
  const listed = new Map<number, Listed>();
  for (const line of stdout.split(/\r?\n/)) {
    const match = row.exec(line);
    if (match)
      listed.set(Number(match[1]), {
        ppid: Number(match[2]),
        started: windows ? Number(match[3]) : Date.parse(match[3] ?? ""),
        pgid: Number(match[4]),
      });
  }
  return listed;
}

interface MarkedProcesses {
  pids: number[];
  /** Set when the listing was incomplete, so a process carrying the marker may have been missed. */
  failure?: Error;
}

// Elsewhere `ps -E` appends each own-user process's environment to its command line.
async function markedProcesses(marker: string, signal: AbortSignal): Promise<MarkedProcesses> {
  if (process.platform === "win32") return { pids: [] };
  const needle = `${RUN_MARKER_VARIABLE}=${marker}`;
  const found: MarkedProcesses = { pids: [] };
  try {
    if (process.platform === "linux") {
      for (const entry of (await until(readdir("/proc"), signal)).filter((name) => /^\d+$/.test(name))) {
        signal.throwIfAborted();
        try {
          const environment = await until(readFile(`/proc/${entry}/environ`, "utf8"), signal);
          if (environment.split("\0").includes(needle)) found.pids.push(Number(entry));
        } catch (error) {
          signal.throwIfAborted();
          // A process that exited meanwhile, or belongs to another user, cannot carry the marker.
          if (!["ENOENT", "ESRCH", "EACCES", "EPERM"].includes(errorCode(error) ?? "")) found.failure = error as Error;
        }
      }
      return found;
    }
    const { stdout } = await until(
      promisify(execFile)("ps", ["-A", "-E", "-ww", "-o", "pid=,command="], {
        maxBuffer: 64 * 1024 * 1024,
        signal,
        ...TOOL_TIMEOUT,
      }),
      signal,
    );
    for (const line of stdout.split("\n")) {
      const [pid, ...words] = line.trim().split(/\s+/);
      if (words.includes(needle)) found.pids.push(Number(pid));
    }
  } catch (error) {
    signal.throwIfAborted();
    found.failure = error as Error;
  }
  return found;
}

export async function verifyUnixOwnership(signal = NEVER_ABORTED): Promise<void> {
  const check = within(signal, TOOL_TIMEOUT.timeout);
  try {
    check.signal.throwIfAborted();
    const self = (await listProcesses(check.signal)).get(process.pid);
    if (!self || !Number.isFinite(self.started) || !Number.isFinite(self.pgid)) {
      throw new Error("ps did not report the process identity and group needed for ownership");
    }
    if (process.platform === "linux") {
      await until(readdir("/proc"), check.signal);
      await readFile("/proc/self/environ", { signal: check.signal });
    } else {
      const { failure } = await markedProcesses("", check.signal);
      if (failure) throw failure;
    }
    check.signal.throwIfAborted();
  } finally {
    check.release();
  }
}

export interface Ownership {
  /** The latest listing error, cleared by the next successful listing: processes may have gone unseen. */
  readonly failure: Error | undefined;
  /** Every process recorded so far, whether or not it is still running. */
  readonly recorded: number[];
  /** Unix: whether the latest successful listing shows the process in that process group. */
  inGroup(pid: number, pgid: number): boolean;
  /**
   * Lists processes once, also looking for those that carry the run marker, and returns the owned ones in it.
   * Rejects once `signal` aborts, leaving nothing running.
   */
  refresh(signal?: AbortSignal): Promise<number[]>;
  /**
   * Windows: asks the helper for the job's members and discards the answer, which proves that it responds without
   * changing anything. Rejects when it does not answer within its request time, or once `signal` aborts. Resolves at
   * once without a job.
   */
  probeJob(signal: AbortSignal): Promise<void>;
  /**
   * Windows: ends every process in the run's job and resolves once the job holds none. Rejects with the helper's
   * diagnostic when it refuses or cannot be reached, or once `signal` aborts. Resolves at once without a job.
   * Calls `onTerminated` once the job was terminated, even if some of its processes then fail to go.
   */
  terminateJob(signal: AbortSignal, onTerminated?: () => void): Promise<void>;
  /** Stops the periodic listing and releases the Windows job; `refresh` keeps working without them. */
  stop(): void;
  /**
   * Windows: resolves once the stopped job helper has exited, killing it if it lingers. Rejects if `signal` aborts
   * first. Resolves at once without a job.
   */
  helperExited(signal: AbortSignal): Promise<void>;
}

const MEMBERS_CODE = `
using System;
using System.Runtime.InteropServices;
using System.Diagnostics;
using System.Threading;
public static class PiJob {
  // The probe may take JOB_REQUEST_MS of the shared deadline, so permission gets only what remains of it. A request
  // that a stalled helper reads late is then refused even though the parent has long since returned.
  const long PermissionMs = ${BUDGET_MS - JOB_REQUEST_MS};
  static long checkedAt = -1;
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr OpenJobObject(uint access, bool inherit, string name);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool QueryInformationJobObject(IntPtr job, int kind, IntPtr buffer, uint length, IntPtr returned);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateJobObject(IntPtr job, uint exitCode);
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  static void Check(bool ok, string call) {
    if (!ok) throw new Exception(call + " failed with error " + Marshal.GetLastWin32Error());
  }
  // Returns Zero once the launcher has exited without the job existing: it creates the job before it starts anything.
  // Any other reason for not opening the job, such as denied access, is an error.
  public static IntPtr Open(string name, int timeoutMs, int launcherPid) {
    DateTime deadline = DateTime.UtcNow.AddMilliseconds(timeoutMs);
    IntPtr launcher = OpenProcess(0x100000, false, (uint)launcherPid);
    bool gone = launcher == IntPtr.Zero;
    if (gone) Check(Marshal.GetLastWin32Error() == 87, "OpenProcess");
    try {
      for (;;) {
        gone = gone || WaitForSingleObject(launcher, 0) == 0;
        IntPtr job = OpenJobObject(0x000C, false, name);
        if (job != IntPtr.Zero) return job;
        Check(Marshal.GetLastWin32Error() == 2, "OpenJobObject");
        if (gone) return job;
        Check(DateTime.UtcNow < deadline, "OpenJobObject");
        Thread.Sleep(50);
      }
    } finally { if (launcher != IntPtr.Zero) CloseHandle(launcher); }
  }
  public static void Terminate(IntPtr job) {
    if (job == IntPtr.Zero) return;
    bool permitted = checkedAt >= 0 && (Stopwatch.GetTimestamp() - checkedAt) * 1000 / Stopwatch.Frequency <= PermissionMs;
    if (!permitted) throw new Exception("termination permission expired; the job was not terminated");
    Check(TerminateJobObject(job, 1), "TerminateJobObject");
  }
  public static string Members(IntPtr job) {
    if (job == IntPtr.Zero) return "";
    int size = 8 + IntPtr.Size * 4096;
    IntPtr buffer = Marshal.AllocHGlobal(size);
    try {
      Check(QueryInformationJobObject(job, 3, buffer, (uint)size, IntPtr.Zero), "QueryInformationJobObject");
      string[] ids = new string[Marshal.ReadInt32(buffer, 4)];
      for (int i = 0; i < ids.Length; i++) ids[i] = Marshal.ReadIntPtr(buffer, 8 + i * IntPtr.Size).ToString();
      checkedAt = Stopwatch.GetTimestamp();
      return string.Join(" ", ids);
    } finally { Marshal.FreeHGlobal(buffer); }
  }
}`;

const LAUNCH_CODE = `
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
public static class PiLaunch {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct StartupInfo {
    public int size; public string reserved; public string desktop; public string title;
    public int x, y, width, height, columns, rows, fill, flags;
    public short show, reservedSize; public IntPtr reservedBytes, input, output, error;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct ProcessInformation { public IntPtr process, thread; public int processId, threadId; }
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr CreateJobObject(IntPtr attributes, string name);
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int which);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetHandleInformation(IntPtr handle, uint mask, uint flags);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool CreateProcess(string application, StringBuilder commandLine, IntPtr processAttributes, IntPtr threadAttributes, bool inherit, uint flags, IntPtr environment, string directory, ref StartupInfo startup, out ProcessInformation information);
  [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
  [DllImport("kernel32.dll", SetLastError = true)] static extern uint ResumeThread(IntPtr thread);
  [DllImport("kernel32.dll")] static extern bool TerminateProcess(IntPtr process, uint code);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetExitCodeProcess(IntPtr process, out uint code);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  static void Check(bool ok, string call) {
    if (!ok) throw new Exception(call + " failed with error " + Marshal.GetLastWin32Error());
  }
  // A failure must not end the task. Without the note, cleanup keeps the session.
  static void NotePid(string record, int pid) {
    try {
      using (FileStream file = new FileStream(record, FileMode.Open, FileAccess.Write, FileShare.ReadWrite)) {
        byte[] note = Encoding.ASCII.GetBytes("{\\"pid\\":" + (uint)pid + "}\\n");
        file.Seek(0, SeekOrigin.End);
        file.Write(note, 0, note.Length);
      }
    } catch (Exception) { }
  }
  public static int Run(string jobName, string commandLine, string record, string ready) {
    IntPtr job = CreateJobObject(IntPtr.Zero, jobName);
    Check(job != IntPtr.Zero, "CreateJobObject");
    Check(AssignProcessToJobObject(job, GetCurrentProcess()), "AssignProcessToJobObject");
    StartupInfo startup = new StartupInfo();
    startup.size = Marshal.SizeOf(startup);
    startup.flags = 0x100;
    startup.input = GetStdHandle(-10);
    startup.output = GetStdHandle(-11);
    // Managed output is combined. Reserve the launcher's stderr for the acknowledgement and diagnostics.
    startup.error = ready == "" ? GetStdHandle(-12) : startup.output;
    foreach (IntPtr handle in new IntPtr[] { startup.input, startup.output, startup.error }) SetHandleInformation(handle, 1, 1);
    ProcessInformation started;
    uint flags = ready == "" ? 0u : 0x08000004u; // CREATE_NO_WINDOW | CREATE_SUSPENDED
    if (!CreateProcess(null, new StringBuilder(commandLine), IntPtr.Zero, IntPtr.Zero, true, flags, IntPtr.Zero, null, ref startup, out started)) {
      int error = Marshal.GetLastWin32Error();
      throw new Exception((error == 2 || error == 3 ? "spawn ENOENT: " : "") + "CreateProcess failed with error " + error);
    }
    try {
      if (ready != "") {
        Check(ResumeThread(started.thread) == 1, "ResumeThread");
        Console.Error.WriteLine(ready);
      }
    } catch (Exception) {
      TerminateProcess(started.process, 1);
      CloseHandle(started.process);
      throw;
    } finally { CloseHandle(started.thread); }
    if (record != "") NotePid(record, started.processId);
    WaitForSingleObject(started.process, 0xFFFFFFFF);
    uint code;
    Check(GetExitCodeProcess(started.process, out code), "GetExitCodeProcess");
    return (int)code;
  }
}`;

const jobName = (marker: string) => `Local\\pi-subagents-${marker}`;

const powershell = (script: string) => [
  "-NoProfile",
  "-NonInteractive",
  "-EncodedCommand",
  Buffer.from(script, "utf16le").toString("base64"),
];

/** PowerShell also ends a single-quoted string at a typographic quote. */
const quoteLiteral = (value: string) => `'${value.replace(/['\u2018-\u201b]/g, "$&$&")}'`;

/**
 * Add-Type leaves a directory in the temp directory until PowerShell exits by itself, and more when it is killed, so it
 * gets the run's own. The compiler inherits a lease of its own, since it can outlive a killed PowerShell. Pi must not
 * inherit one.
 */
const compile = (code: string, marker: string) => {
  const directory = scratchDirectory(marker);
  return `
  $compilerDir = ${quoteLiteral(directory)}
  $leaseFile = ${quoteLiteral(leaseOf(directory))}
  $lease = [IO.File]::Open($leaseFile, 'Open', 'Read', 'ReadWrite')
  if ((New-Object IO.StreamReader($lease)).ReadToEnd().Trim() -cne '${marker}') { throw 'the compiler directory was retired' }
  $temp = [Environment]::GetEnvironmentVariable('TEMP')
  $tmp = [Environment]::GetEnvironmentVariable('TMP')
  [Environment]::SetEnvironmentVariable('TEMP', $compilerDir)
  [Environment]::SetEnvironmentVariable('TMP', $compilerDir)
  $compilerLease = [IO.File]::Open($leaseFile, 'Open', 'Read', 'ReadWrite, Inheritable')
  Add-Type -TypeDefinition @'${code}
'@
  $compilerLease.Dispose()
  [Environment]::SetEnvironmentVariable('TEMP', $temp)
  [Environment]::SetEnvironmentVariable('TMP', $tmp)`;
};

const membersScript = (marker: string, launcherPid: number) => `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try {${compile(MEMBERS_CODE, marker)}
  $job = [PiJob]::Open('${jobName(marker)}', ${JOB_STARTUP_MS - JOB_REQUEST_MS}, ${launcherPid})
  [Console]::Out.WriteLine('ready')
  while ($null -ne ($request = [Console]::In.ReadLine())) {
    if ($request -ceq 'members') { [Console]::Out.WriteLine('pids ' + [PiJob]::Members($job)) }
    elseif ($request -ceq 'terminate') { [PiJob]::Terminate($job); [Console]::Out.WriteLine('terminated') }
    else { [Console]::Out.WriteLine('error unknown request ' + ($request -replace '\\s+', ' ')) }
  }
} catch {
  [Console]::Out.WriteLine('error ' + ($_.Exception.Message -replace '\\s+', ' '))
  exit 1
}`;

export const commandStartLine = (marker: string) => `TaskCrew command started: ${marker}`;

// Pi's events travel on stdout, so launcher diagnostics go to stderr.
const launchScript = (marker: string, record: string, managed: boolean) => `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try {${compile(LAUNCH_CODE, marker)}
  $commandLine = [Environment]::GetEnvironmentVariable('${COMMAND_LINE_VARIABLE}')
  [Environment]::SetEnvironmentVariable('${COMMAND_LINE_VARIABLE}', $null)
  [Environment]::SetEnvironmentVariable('PSModulePath', [Environment]::GetEnvironmentVariable('${MODULE_PATH_VARIABLE}'))
  [Environment]::SetEnvironmentVariable('${MODULE_PATH_VARIABLE}', $null)
  exit [PiLaunch]::Run('${jobName(marker)}', $commandLine, ${quoteLiteral(record)}, '${managed ? commandStartLine(marker) : ""}')
} catch {
  $reason = $_.Exception
  if ($reason.InnerException) { $reason = $reason.InnerException }
  [Console]::Error.WriteLine('${managed ? "Could not safely launch command: " : "Failed to launch pi: "}' + $reason.Message)
  exit ${LAUNCH_FAILED_EXIT_CODE}
}`;

/** Quotes one argument the way the C runtime of the started program splits a Windows command line. */
function quoteArgument(argument: string): string {
  if (argument !== "" && !/[\s"]/.test(argument)) return argument;
  return `"${argument.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
}

export interface Launch {
  command: string;
  args: string[];
  /** Added to the environment of the launched process. */
  env: Record<string, string>;
  /** The exit code with which the launcher reports that it could not start the command. Only a launcher has one. */
  launchFailureCode?: number;
  /** Windows: where the launcher and job helper compile and the periodic listing puts its temporary files. */
  scratch?: Scratch;
}

/**
 * How to start `command` so that the run owns whatever it starts. Windows needs the launcher to join the job before
 * it starts the command: a process created outside the job could never be claimed afterwards. The launcher then adds the
 * command's pid to the history `record`, if there is one.
 */
export function ownedLaunch(command: string, args: string[], marker: string, record = "", managed = false): Launch {
  const env = { [RUN_MARKER_VARIABLE]: marker };
  if (process.platform !== "win32") return { command, args, env };
  return {
    command: powershellPath(),
    args: powershell(launchScript(marker, record, managed)),
    launchFailureCode: LAUNCH_FAILED_EXIT_CODE,
    scratch: claimScratch(marker),
    env: {
      ...env,
      [COMMAND_LINE_VARIABLE]: [command, ...args].map(quoteArgument).join(" "),
      ...(process.env["PSModulePath"] === undefined ? {} : { [MODULE_PATH_VARIABLE]: process.env["PSModulePath"] }),
    },
  };
}

interface Job {
  /**
   * The pids in the job now. Rejects once the job can no longer be queried, or once `signal` aborts. Only a request
   * made while `starting` may wait out the helper's startup; during cleanup the helper has `JOB_REQUEST_MS` like any
   * later request.
   */
  members(starting: boolean, signal: AbortSignal): Promise<number[]>;
  /** Ends every process in the job. Rejects with the helper's diagnostic if it refuses. */
  terminate(signal: AbortSignal): Promise<void>;
  stop(): void;
  /** Resolves once the stopped helper has exited, killing it if it lingers. Rejects if `signal` aborts first. */
  exited(signal: AbortSignal): Promise<void>;
}

/**
 * Reads and ends the job the launcher creates. The job lives while a process is in it or a handle is open, and this
 * PowerShell helper keeps a handle open. It waits for the launcher to create the job, or to exit without having done
 * so, then answers one line per request: `ready` once that is settled, then `pids ...` per `members` request (none
 * when there is no job) and `terminated` per `terminate` request. Any other request gets an `error` reply and no effect.
 */
function trackJob(marker: string, launcherPid: number): Job {
  const helper = spawn(powershellPath(), powershell(membersScript(marker, launcherPid)), {
    stdio: ["pipe", "pipe", "ignore"],
    windowsHide: true,
  });
  const exit = new Promise<void>((resolve) => helper.once("exit", () => resolve()));
  const startedAt = Date.now();
  const waiting: { operation: string; resolve: (line: string) => void; reject: (error: Error) => void }[] = [];
  const nextLine = (operation: string) =>
    new Promise<string>((resolve, reject) => waiting.push({ operation, resolve, reject }));
  nextLine("initialization").catch(() => {}); // the `ready` handshake; a failure also rejects every later request
  let failure: Error | undefined;
  let stopped = false;
  const settleAll = (error: Error) => {
    for (const request of waiting.splice(0)) request.reject(error);
  };
  const fail = (error: Error) => {
    // Refused signals make `kill` emit an error of its own, which must not start another round.
    if (failure || stopped) return;
    failure = error;
    helper.kill();
    settleAll(error);
  };
  createInterface({ input: helper.stdout }).on("line", (line) => {
    if (line.startsWith("error ")) {
      const operation = waiting[0]?.operation ?? "request";
      fail(new Error(`Windows job object ${operation} failed: ${line.slice(6)}`));
    } else {
      waiting.shift()?.resolve(line);
    }
  });
  helper.on("error", fail);
  helper.on("exit", () => {
    if (!stopped) fail(new Error("Windows job helper exited"));
  });
  helper.stdin.on("error", fail);

  async function request(line: string, operation: string, wait: number, signal: AbortSignal): Promise<string> {
    signal.throwIfAborted();
    if (failure) throw failure;
    if (stopped) throw new Error("Windows job tracking stopped");
    const timer = setTimeout(() => fail(new Error("Windows job helper did not answer")), wait);
    try {
      const answer = nextLine(operation);
      helper.stdin.write(`${line}\n`);
      return await until(answer, signal);
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    // The helper compiles its code and waits for the job first, so a request made at launch may wait long.
    async members(starting, signal) {
      const wait = Math.max(starting ? startedAt + JOB_STARTUP_MS - Date.now() : 0, JOB_REQUEST_MS);
      return (await request("members", "membership inspection", wait, signal))
        .slice("pids".length)
        .split(" ")
        .filter(Boolean)
        .map(Number);
    },
    async terminate(signal) {
      const reply = await request("terminate", "termination", JOB_REQUEST_MS, signal);
      if (reply !== "terminated") throw new Error(`Windows job helper replied "${reply}" to the terminate request`);
    },
    stop() {
      if (stopped) return;
      stopped = true;
      helper.stdin.end();
      // Input already written stays executable, so a helper that has not answered yet must not read it.
      if (waiting.length > 0) helper.kill();
      settleAll(new Error("Windows job tracking stopped"));
    },
    async exited(signal) {
      // A helper that could not be started never reports an exit.
      if (helper.pid === undefined) return;
      const grace = within(signal, HELPER_EXIT_MS);
      try {
        await until(exit, grace.signal);
      } catch {
        helper.kill();
        await until(exit, signal).catch(() => {
          throw new Error("the Windows job helper did not exit");
        });
      } finally {
        grace.release();
      }
    },
  };
}

/**
 * Records the child and every process found beneath it or beneath a recorded process that is still listed, from the
 * launch on. A parent that has exited links nothing: its pid may belong to another process by now. Only the run
 * marker (Linux, macOS) or the job (Windows, which needs the `marker` the run was launched with) ties such a process
 * to the run.
 */
export function trackOwnership(child: ChildProcess, marker?: string, listingDirectory?: string): Ownership {
  const owned = new Map<number, number>();
  let latest = new Map<number, Listed>();
  let listFailure: Error | undefined;
  let markerFailure: Error | undefined;
  let jobFailure: Error | undefined;
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  const lifetime = new AbortController();
  const job =
    process.platform === "win32" && marker !== undefined && child.pid !== undefined && isRunning(child)
      ? trackJob(marker, child.pid)
      : undefined;

  async function scan(cleanup: boolean, signal: AbortSignal): Promise<number[]> {
    const marked = cleanup && marker ? await markedProcesses(marker, signal) : { pids: [] };
    signal.throwIfAborted();
    if (cleanup) markerFailure = marked.failure;
    // Without a listing the job can still vouch for its members.
    let listed = new Map<number, Listed>();
    try {
      listed = await listProcesses(signal, cleanup ? undefined : listingDirectory);
      latest = listed;
      listFailure = undefined;
    } catch (error) {
      signal.throwIfAborted();
      listFailure = error as Error;
    }

    let members: number[] = [];
    try {
      if (!stopped) members = (await job?.members(!cleanup, signal)) ?? [];
    } catch (error) {
      signal.throwIfAborted();
      jobFailure = error as Error;
    }

    // Windows timestamps are exact; only the `ps` ones shift.
    const tolerance = process.platform === "win32" ? 0 : PS_START_TOLERANCE_MS;
    const sameStart = (a: number, b: number) => Math.abs(a - b) <= tolerance;
    const children = new Map<number, number[]>();
    for (const [pid, { ppid }] of listed) children.set(ppid, [...(children.get(ppid) ?? []), pid]);

    const record = (pid: number) => {
      const entry = listed.get(pid);
      const previous = owned.get(pid);
      if (entry && (previous === undefined || !sameStart(entry.started, previous))) owned.set(pid, entry.started);
    };
    // The job lists only live processes; one the listing predates may have no entry yet.
    const recordMember = (pid: number) => {
      if (listed.has(pid)) record(pid);
      else if (!owned.has(pid)) owned.set(pid, Number.NaN);
    };

    // A pid whose start differs now belongs to a different process than the one recorded.
    for (const [pid, started] of owned) {
      const entry = listed.get(pid);
      if (entry && !sameStart(entry.started, started)) owned.delete(pid);
    }
    if (child.pid !== undefined && isRunning(child)) record(child.pid);
    marked.pids.forEach(record);
    members.forEach(recordMember);

    const tree = new Set(owned.keys());
    for (const pid of tree) {
      const parent = listed.get(pid);
      if (!parent) continue;
      for (const found of children.get(pid) ?? []) {
        if ((listed.get(found)?.started ?? Number.NaN) + tolerance < parent.started) continue;
        record(found);
        tree.add(found);
      }
    }
    return [...tree].filter((pid) => listed.has(pid) || members.includes(pid));
  }

  const poll = async () => {
    await scan(false, lifetime.signal).catch(() => {});
    if (!stopped) timer = setTimeout(poll, POLL_MS).unref();
  };
  void poll();

  return {
    get failure() {
      return listFailure ?? markerFailure ?? jobFailure;
    },
    get recorded() {
      return [...owned.keys()];
    },
    inGroup: (pid, pgid) => latest.get(pid)?.pgid === pgid,
    refresh: (signal = NEVER_ABORTED) => scan(true, signal),
    async probeJob(signal) {
      await job?.members(false, signal);
    },
    async terminateJob(signal, onTerminated) {
      if (!job) return;
      await job.terminate(signal);
      onTerminated?.();
      // Only a query that finds nobody left confirms it; the processes need a moment to go.
      const confirmation = within(signal, JOB_CONFIRM_MS);
      let remaining: number[] = [];
      try {
        do {
          remaining = await job.members(false, confirmation.signal);
          if (remaining.length > 0) await delay(JOB_CONFIRM_POLL_MS, undefined, { signal: confirmation.signal });
        } while (remaining.length > 0);
      } catch (error) {
        signal.throwIfAborted();
        if (remaining.length === 0) throw error;
        throw new Error(
          `could not confirm that processes ${remaining.join(", ")} stopped after the job was terminated`,
        );
      } finally {
        confirmation.release();
      }
    },
    stop() {
      if (stopped) return;
      stopped = true;
      lifetime.abort();
      clearTimeout(timer);
      job?.stop();
    },
    async helperExited(signal) {
      await job?.exited(signal);
    },
  };
}

/**
 * Windows: waits for the stopped job helper to exit, then removes the run's scratch files. Call it once the launcher is
 * done. Rejects when either is unconfirmed after `ms`, and then starts nothing more; a later recovery finds the rest.
 */
export async function releaseLaunch({ scratch }: Launch, owned: Ownership | undefined, ms: number): Promise<void> {
  if (!scratch) return;
  const deadline = Date.now() + ms;
  const { signal, release } = within(NEVER_ABORTED, ms);
  let refusal: Error | undefined;
  // The timer behind the signal can be late.
  const mayStart = () => {
    signal.throwIfAborted();
    if (Date.now() >= deadline) throw new Error("no time was left");
  };
  try {
    try {
      await owned?.helperExited(signal);
    } finally {
      // The removal needs the lease for itself.
      closeSync(scratch.lease);
    }
    for (;;) {
      try {
        return await until(removeScratch(scratch.directory, mayStart), signal);
      } catch (error) {
        if (signal.aborted || Date.now() >= deadline) {
          const reason = (refusal ?? (error as Error)).message;
          throw new Error(`could not remove the compiler directory ${scratch.directory}: ${reason}`);
        }
        // A compiler or a stopped listing may still hold the lease.
        refusal = error as Error;
        await delay(POLL_MS, undefined, { signal }).catch(() => {});
      }
    }
  } finally {
    release();
  }
}
