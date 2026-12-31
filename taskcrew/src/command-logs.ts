import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  unlinkSync,
  writeSync,
  type BigIntStats,
} from "node:fs";
import { lstat, mkdir, open, readdir, realpath, rmdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { secureDirectory, verifyPrivateWindowsDirectory } from "./history.js";
import { errorCode } from "./process-ownership.js";
import { inspectProcess } from "./process-tree.js";
import { holdInPlace, isRandomUUID } from "./windows-scratch-lease.js";

const PREFIX = "pi-taskcrew-commands-";
const OWNER = "owner";
const windows = process.platform === "win32";
const uid = process.getuid?.();
const logName = (name: string) => name.endsWith(".log") && isRandomUUID(name.slice(0, -4));
const identity = ({ dev, ino }: { dev: bigint; ino: bigint }) => `${dev}:${ino}`;
const samePath = (a: string, b: string) => relative(a, b) === "";

interface Directory {
  path: string;
  identity: string;
}

function checkDirectory(dir: Directory) {
  const stats = lstatSync(dir.path, { bigint: true });
  if (
    !stats.isDirectory() ||
    identity(stats) !== dir.identity ||
    !samePath(realpathSync(dir.path), dir.path) ||
    (!windows && (Number(stats.uid) !== uid || (stats.mode & 0o077n) !== 0n))
  ) {
    throw new Error("Temporary command storage is no longer private.");
  }
}

async function protectedTemp(): Promise<string> {
  const temp = await realpath(tmpdir());
  if (!(await lstat(temp)).isDirectory()) throw new Error("Temporary storage is not a directory.");
  if (!windows) {
    for (let path = temp; ; path = dirname(path)) {
      const { uid: owner, mode } = await lstat(path);
      if ((owner !== uid && owner !== 0) || ((mode & 0o022) !== 0 && (mode & 0o1000) === 0)) {
        throw new Error("Temporary storage could be replaced by another user.");
      }
      if (path === dirname(path)) break;
    }
  }
  return temp;
}

async function reclaim(temp: string, signal: AbortSignal) {
  for (const name of await readdir(temp)) {
    if (signal.aborted) return;
    if (!name.startsWith(PREFIX)) continue;
    const [pid, key] = name.slice(PREFIX.length).split(/-(.*)/, 2);
    if (!pid || !/^[1-9]\d*$/.test(pid) || !key || !isRandomUUID(key) || inspectProcess(Number(pid)) !== "exited")
      continue;
    const path = join(temp, name);
    try {
      const stats = await lstat(path, { bigint: true });
      if (!stats.isDirectory()) continue;
      await removeDirectory({ path, identity: identity(stats) }, signal);
    } catch {
      // A missing, changed or inaccessible directory cannot be verified as ours.
      if (signal.aborted) return;
    }
  }
}

async function removeDirectory(dir: Directory, signal?: AbortSignal) {
  const mayStart = () => signal?.throwIfAborted();
  const held = windows ? await holdInPlace(dir.path, mayStart) : undefined;
  if (windows && !held) return;
  try {
    checkDirectory(dir);
    if (windows) await verifyPrivateWindowsDirectory(dir.path, signal);
    mayStart();
    const marker = join(dir.path, OWNER);
    const info = await lstat(marker);
    if (!info.isFile() || info.nlink !== 1 || info.size !== basename(dir.path).length) return;
    const file = await open(marker, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const buffer = Buffer.alloc(info.size);
      if ((await file.read(buffer)).bytesRead !== info.size || buffer.toString() !== basename(dir.path)) return;
    } finally {
      await file.close();
    }
    const entries = (await readdir(dir.path, { withFileTypes: true })).filter(({ name }) => name !== held?.name);
    if (entries.some((entry) => !entry.isFile() || (entry.name !== OWNER && !logName(entry.name)))) return;
    for (const { name } of entries.filter(({ name }) => name !== OWNER)) {
      mayStart();
      checkDirectory(dir);
      await unlink(join(dir.path, name));
    }
    mayStart();
    checkDirectory(dir);
    await unlink(marker);
  } finally {
    await held?.file.close();
  }
  mayStart();
  checkDirectory(dir);
  await rmdir(dir.path);
  return true;
}

async function prepareDirectory(): Promise<Directory> {
  const signal = AbortSignal.timeout(5000);
  const temp = await protectedTemp();
  await reclaim(temp, signal);
  signal.throwIfAborted();
  const path = join(temp, `${PREFIX}${process.pid}-${randomUUID()}`);
  await mkdir(path, { mode: 0o700 });
  const dir = { path, identity: identity(await lstat(path, { bigint: true })) };
  try {
    const held = windows ? await holdInPlace(path, () => signal.throwIfAborted()) : undefined;
    if (windows && !held) throw new Error("Could not hold temporary command storage in place.");
    try {
      await secureDirectory(path, { known: dir.identity, signal });
      checkDirectory(dir);
      await writeFile(join(path, OWNER), basename(path), { flag: "wx", mode: 0o600 });
    } finally {
      await held?.file.close();
    }
    return dir;
  } catch (error) {
    checkDirectory(dir);
    await rmdir(path).catch(() => undefined);
    throw error;
  }
}

interface StoredLog {
  path: string;
  identity: string;
  fd: number | undefined;
  size: number;
  stopped: boolean;
}

export interface CommandLog {
  write(bytes: Buffer): void;
  retainedBytes(): number;
  read(): Buffer | undefined;
  complete(): void;
}

export function createCommandLogStore({ perCommand, perSession }: { perCommand: number; perSession: number }) {
  let directory: Promise<Directory | undefined> | undefined;
  let closing = false;
  let used = 0;
  const completed = new Set<StoredLog>();
  const active = new Set<StoredLog>();

  function close(log: StoredLog) {
    if (log.fd === undefined) return;
    const fd = log.fd;
    log.fd = undefined;
    closeSync(fd);
  }

  function forget(log: StoredLog) {
    used -= log.size;
    log.size = 0;
    completed.delete(log);
  }

  function makeSpace(dir: Directory, bytes: number) {
    for (const log of completed) {
      if (perSession - used >= bytes) break;
      try {
        checkDirectory(dir);
        if (identity(lstatSync(log.path, { bigint: true })) === log.identity) unlinkSync(log.path);
        forget(log);
      } catch (error) {
        if (errorCode(error) === "ENOENT") forget(log);
      }
    }
    return Math.min(bytes, perSession - used);
  }

  return {
    async create(): Promise<CommandLog | undefined> {
      if (closing) return;
      const dir = await (directory ??= prepareDirectory().catch(() => undefined));
      if (!dir || closing || !makeSpace(dir, 1)) return;
      const path = join(dir.path, `${randomUUID()}.log`);
      let log: StoredLog;
      try {
        const held = windows ? await holdInPlace(dir.path, () => {}) : undefined;
        if (windows && !held) return;
        try {
          if (closing) return;
          checkDirectory(dir);
          const fd = openSync(path, "wx", 0o600);
          try {
            log = { path, identity: identity(fstatSync(fd, { bigint: true })), fd, size: 0, stopped: false };
            active.add(log);
          } catch (error) {
            closeSync(fd);
            throw error;
          }
        } finally {
          await held?.file.close();
        }
      } catch {
        return;
      }
      const isPrivateLog = (info: BigIntStats) =>
        info.isFile() &&
        identity(info) === log.identity &&
        info.size === BigInt(log.size) &&
        info.nlink === 1n &&
        (windows || (Number(info.uid) === uid && (info.mode & 0o077n) === 0n));
      const isRetained = () => {
        checkDirectory(dir);
        return isPrivateLog(lstatSync(path, { bigint: true }));
      };
      const retainedBytes = () => {
        try {
          return log.size && isRetained() ? log.size : 0;
        } catch {
          return 0;
        }
      };
      return {
        retainedBytes,
        write(bytes) {
          if (log.stopped || log.fd === undefined) return;
          let offset = 0;
          try {
            if (!isRetained()) {
              log.stopped = true;
              return;
            }
            const count = makeSpace(dir, Math.min(bytes.length, perCommand - log.size));
            while (offset < count) {
              const written = writeSync(log.fd, bytes, offset, count - offset, log.size);
              if (written === 0) break;
              offset += written;
              log.size += written;
              used += written;
            }
          } catch {
            // Bytes already written remain readable even when the file system refuses the rest.
          }
          log.stopped = offset < bytes.length || log.size === perCommand;
        },
        read() {
          if (!retainedBytes()) return;
          let fd: number | undefined;
          try {
            fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
            if (!isPrivateLog(fstatSync(fd, { bigint: true }))) return;
            const buffer = Buffer.alloc(log.size);
            for (let offset = 0; offset < buffer.length;) {
              const count = readSync(fd, buffer, offset, buffer.length - offset, offset);
              if (count === 0) return;
              offset += count;
            }
            return buffer;
          } catch {
            return;
          } finally {
            if (fd !== undefined) closeSync(fd);
          }
        },
        complete() {
          close(log);
          active.delete(log);
          completed.add(log);
        },
      };
    },
    async dispose() {
      closing = true;
      const dir = await directory;
      for (const log of active) close(log);
      active.clear();
      completed.clear();
      if (dir && !(await removeDirectory(dir))) throw new Error("Could not verify temporary command storage.");
    },
  };
}
