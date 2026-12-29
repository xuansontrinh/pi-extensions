import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, constants, openSync, writeFileSync } from "node:fs";
import { chmod, lstat, mkdir, realpath, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual, promisify } from "node:util";
import { powershellPath, TOOL_TIMEOUT } from "./process-ownership.js";

/** The directory in Pi's agent directory that only this extension uses. */
export const ownDirectory = (agentDir: string) => resolve(agentDir, "taskcrew");

/** Pi looks for sessions in other directories, so it never lists these. */
export const historyDirectory = (agentDir: string) => join(ownDirectory(agentDir), "history");

export const SESSION_SUFFIX = ".jsonl";
/**
 * The extension's own notes on the session of the same name, one per line, so that a write that is cut off spoils no
 * earlier one. Only a session with such a file is the extension's to remove.
 */
export const RECORD_SUFFIX = ".record";

/** The parent, then the child Pi, which writes to the session, and then when the task ended. */
type RecordNote = { pid: number } | { completedAt: number };

export interface HistorySession {
  /** For the child Pi to create. */
  file: string;
  /** For the Windows launcher, which alone knows the pid of the child Pi and notes it here itself. */
  record: string;
  /** Notes the pid of the child Pi. Until then, the session is never removed as interrupted. */
  usedBy(pid: number): void;
  /** Call it once no process writes to the session any more. */
  complete(): Promise<void>;
}

export interface HistoryStore {
  /** Gives nothing if the signal was aborted or, after a warning, if the session could not be saved. */
  startSession(signal?: AbortSignal): Promise<HistorySession | undefined>;
}

export interface HistoryStoreOptions {
  agentDir: string;
  /** From the history settings. */
  problem?: string | undefined;
  onWarning: (message: string) => void;
}

const PATH_VARIABLE = "TASKCREW_PATH";
const REPLACEMENT_VARIABLE = "TASKCREW_REPLACEMENT";

const TRUSTED_IDENTITIES = `
$ErrorActionPreference = 'Stop'
$user = [Security.Principal.WindowsIdentity]::GetCurrent().User
$system = [Security.Principal.SecurityIdentifier]::new('S-1-5-18')
$administrators = [Security.Principal.SecurityIdentifier]::new('S-1-5-32-544')
$trusted = @($user, $system, $administrators)`;

/** Replaces the access rules in one step, so that the directory is not open meanwhile. Its content inherits them. */
const RESTRICT_ACCESS = `${TRUSTED_IDENTITIES}
$directory = [IO.DirectoryInfo]::new($env:${PATH_VARIABLE})
$owner = $directory.GetAccessControl().GetOwner([Security.Principal.SecurityIdentifier])
if ($trusted -notcontains $owner) { throw 'its owner could open it again' }
$access = [Security.AccessControl.DirectorySecurity]::new()
$access.SetAccessRuleProtection($true, $false)
foreach ($identity in $trusted) {
  $access.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($identity, 'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Allow'))
}
$directory.SetAccessControl($access)`;

const REFUSE_SHARED_FILE = `${TRUSTED_IDENTITIES}
$access = [IO.FileInfo]::new($env:${PATH_VARIABLE}).GetAccessControl()
if ($trusted -notcontains $access.GetOwner([Security.Principal.SecurityIdentifier])) { throw 'another user owns it' }
$reading = [int][Security.AccessControl.FileSystemRights]'ReadAndExecute, Synchronize'
foreach ($rule in $access.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
  if ($rule.AccessControlType -ne 'Allow' -or $trusted -contains $rule.IdentityReference) { continue }
  if (([int]$rule.FileSystemRights -band (-bnot $reading)) -ne 0) { throw 'another user can change it' }
}`;

export async function verifyPrivateWindowsDirectory(directory: string, signal?: AbortSignal): Promise<void> {
  await runPowershell(
    `${TRUSTED_IDENTITIES}
$access = [IO.DirectoryInfo]::new($env:${PATH_VARIABLE}).GetAccessControl()
if ($trusted -notcontains $access.GetOwner([Security.Principal.SecurityIdentifier])) { throw 'another user owns it' }
foreach ($rule in $access.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
  if ($rule.AccessControlType -eq 'Allow' -and $trusted -notcontains $rule.IdentityReference) { throw 'shared directory' }
}`,
    directory,
    "Could not verify private temporary storage.",
    { signal },
  );
}

const CREATE_REPLACEMENT = `
$ErrorActionPreference = 'Stop'
$original = [IO.FileInfo]::new($env:${PATH_VARIABLE}).GetAccessControl('Access')
$access = [Security.AccessControl.FileSecurity]::new()
$access.SetSecurityDescriptorSddlForm($original.GetSecurityDescriptorSddlForm('Access'), 'Access')
$replacement = [IO.FileInfo]::new($env:${REPLACEMENT_VARIABLE})
$replacement.Create().Dispose()
$replacement.SetAccessControl($access)`;

const run = promisify(execFile);

async function runPowershell(
  script: string,
  path: string,
  failure: string,
  { replacement, signal }: { replacement?: string; signal?: AbortSignal | undefined } = {},
): Promise<void> {
  try {
    await run(powershellPath(), ["-NoProfile", "-NonInteractive", "-Command", script], {
      env: { ...process.env, [PATH_VARIABLE]: path, [REPLACEMENT_VARIABLE]: replacement },
      windowsHide: true,
      signal,
      ...TOOL_TIMEOUT,
    });
  } catch (cause) {
    // Its message would hold the whole script.
    throw new Error(failure, { cause });
  }
}

async function closeToOthers(directory: string, signal: AbortSignal | undefined): Promise<void> {
  if (process.platform !== "win32") {
    // An access control list lets others in whatever the mode says, and new files inherit it.
    if (process.platform === "darwin") await run("/bin/chmod", ["-N", directory], { signal, ...TOOL_TIMEOUT });
    await chmod(directory, 0o700);
    // Some file systems ignore a change of mode without an error.
    if (((await lstat(directory)).mode & 0o077) !== 0) throw new Error(`${directory} stays open to other users`);
    return;
  }
  await runPowershell(RESTRICT_ACCESS, directory, `Windows did not close ${directory} to other users`, { signal });
}

function refuseOtherOwner(path: string, uid: number) {
  if (process.getuid && uid !== process.getuid()) throw new Error(`another user owns ${path}`);
}

interface SecureOptions<Identity> {
  /** What an earlier call returned. Rejects without a change to the access if something else has taken its place. */
  known?: Identity | undefined;
  signal?: AbortSignal | undefined;
}

/** Returns what tells the directory from one that replaces it. */
export async function secureDirectory(
  directory: string,
  { known, signal }: SecureOptions<string> = {},
): Promise<string> {
  signal?.throwIfAborted();
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const stats = await lstat(directory, { bigint: true });
  if (!stats.isDirectory()) throw new Error(`a link takes the place of ${directory}`);
  const identity = `${stats.dev}:${stats.ino}`;
  if (known !== undefined && identity !== known) throw new Error(`${directory} was replaced`);
  refuseOtherOwner(directory, Number(stats.uid));
  await closeToOthers(directory, signal);
  return identity;
}

async function refuseSharedFile(file: string): Promise<void> {
  const stats = await lstat(file);
  refuseOtherOwner(file, stats.uid);
  const shared = `other users can change ${file}`;
  if (process.platform === "win32") return runPowershell(REFUSE_SHARED_FILE, file, shared);

  // Many Linux systems give each user a group of the same ID and let it write to new files.
  const isGroupWritable = (stats.mode & 0o020) !== 0;
  if ((stats.mode & 0o002) !== 0 || (isGroupWritable && stats.gid !== stats.uid)) throw new Error(shared);
  // An access control list can name more users: on macOS whatever the mode says, on Linux only within its group part.
  if (process.platform === "darwin") {
    const { stdout } = await run("/bin/ls", ["-lde", file], TOOL_TIMEOUT);
    if (/^ \d+: .* allow .*\b(?:write|append|chown)/m.test(stdout)) throw new Error(shared);
  } else if (isGroupWritable) {
    const { stdout } = await run("ls", ["-ld", file], TOOL_TIMEOUT);
    if (/^\S{10}\+/.test(stdout)) throw new Error(shared);
  }
}

/** The user can keep the settings elsewhere behind a link, but another user must not have made that link. */
async function refuseSharedSettings(file: string): Promise<void> {
  const stats = await lstat(file);
  if (!stats.isSymbolicLink()) return refuseSharedFile(file);
  refuseOtherOwner(file, stats.uid);
  // On Windows, a link has access rules of its own, which it inherits from its directory.
  if (process.platform === "win32") {
    await runPowershell(REFUSE_SHARED_FILE, file, `other users can change ${file}`);
  }
  await refuseSharedFile(await realpath(file));
}

/**
 * Rejects if another user could have written the settings. Their directory is closed before the last check, so that
 * nobody can replace them between it and their reading. Their own access is left as it is, or the next start would trust
 * what this one refused. On Windows, closing the directory would also end the access that they inherit from it, so it
 * stays open while they are refused.
 */
export async function verifySettings(file: string): Promise<void> {
  if (process.platform === "win32") await refuseSharedSettings(file);
  await secureDirectory(dirname(file));
  await refuseSharedSettings(file);
}

/** Creates the file that is to replace another one in the same directory, with the same access rights. */
export async function stageReplacement(file: string, replacement: string): Promise<void> {
  const failure = `the access rights of ${file} cannot be kept`;
  if (process.platform === "win32") return runPowershell(CREATE_REPLACEMENT, file, failure, { replacement });
  // Unlike Node, it also copies the group and an access control list.
  await run(process.platform === "darwin" ? "/bin/cp" : "cp", ["-p", file, replacement], TOOL_TIMEOUT);
  // It does not fail if the user may not give the copy the same group.
  if ((await stat(replacement)).gid !== (await stat(file)).gid) throw new Error(failure);
}

interface Storage {
  own: string;
  history: string;
}

/**
 * Creates the extension's directories if needed and closes them to other users, who could otherwise replace what they
 * hold while a task runs. So the outer one is closed before the inner one is looked at. Pi's agent directory above them
 * is the user's to secure. Returns what tells the two from directories that replace them.
 */
export async function secureStorage(
  agentDir: string,
  { known, signal }: SecureOptions<Storage> = {},
): Promise<Storage> {
  const own = await secureDirectory(ownDirectory(agentDir), { known: known?.own, signal });
  return { own, history: await secureDirectory(historyDirectory(agentDir), { known: known?.history, signal }) };
}

/**
 * Secures the storage again for each session, because it can change while a task of a batch waits. A batch without
 * storage still gets one warning.
 */
export function createHistoryStore({ agentDir, problem, onWarning }: HistoryStoreOptions): HistoryStore {
  const warn = (effect: string, error: unknown) => onWarning(`TaskCrew: ${effect}: ${(error as Error).message}`);
  let firstStorage: Storage | undefined;
  let hasWarned = false;

  return {
    async startSession(signal) {
      const path = join(historyDirectory(agentDir), randomUUID());
      const record = path + RECORD_SUFFIX;
      function note(content: RecordNote, flags: string | number) {
        const opened = openSync(record, flags);
        try {
          writeFileSync(opened, `${JSON.stringify(content)}\n`);
        } finally {
          closeSync(opened);
        }
      }
      function append(content: RecordNote) {
        try {
          // Without its first line, a record proves nothing, so a later note must not create it again.
          note(content, constants.O_WRONLY | constants.O_APPEND);
        } catch (error) {
          warn("the history of a task may be incomplete", error);
        }
      }

      try {
        if (problem) throw new Error(problem);
        const storage = await secureStorage(agentDir, { known: firstStorage, signal });
        firstStorage ??= storage;
        // Sessions that start at once secure the storage before any of them has told which one it is.
        if (!isDeepStrictEqual(storage, firstStorage)) throw new Error(`${historyDirectory(agentDir)} was replaced`);
        signal?.throwIfAborted();
        note({ pid: process.pid }, "wx");
      } catch (error) {
        if (signal?.aborted) return undefined;
        if (!hasWarned) warn("one or more tasks of this call run without saving their history", error);
        hasWarned = true;
        return undefined;
      }
      return {
        file: path + SESSION_SUFFIX,
        record,
        usedBy: (pid) => append({ pid }),
        complete: async () => append({ completedAt: Date.now() }),
      };
    },
  };
}
