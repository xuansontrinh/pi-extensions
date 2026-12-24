import { constants } from "node:fs";
import promises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const EXCLUSIVE = 0x10000000;
const DELETE_ON_CLOSE = 0x40;

/**
 * Gives the open flags that only Windows knows their meaning elsewhere, for the tests that simulate Windows: an
 * exclusive file admits no second opening, what is open cannot be moved or removed, nor can the directories above it, and
 * what is opened for deletion goes when it is closed, unless it is a directory that is not empty.
 */
if (process.platform !== "win32") {
  const { open, rename, rm, rmdir, unlink } = promises;
  const held = new Set<string>();
  const refuse = () => {
    throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
  };
  const isHeld = (path: string) => [...held].some((name) => `${name}${sep}`.startsWith(`${path}${sep}`));

  promises.open = async (path, flags, mode) => {
    const name = String(path);
    if (held.has(name)) refuse();
    if (typeof flags !== "number" || !(flags & EXCLUSIVE)) return open(path, flags, mode);
    held.add(name);
    const isNew = (flags & constants.O_EXCL) !== 0;
    // On Linux, O_CREAT has the value of DELETE_ON_CLOSE.
    const known = (flags & ~(EXCLUSIVE | DELETE_ON_CLOSE)) | (isNew ? constants.O_CREAT : 0);
    try {
      const file = await open(path, known, mode);
      const close = file.close.bind(file);
      let isOpen = true;
      file.close = async () => {
        if (!isOpen) return;
        isOpen = false;
        await close();
        if (flags & DELETE_ON_CLOSE)
          await (isNew ? unlink : rmdir)(path).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== "ENOTEMPTY") throw error;
          });
        held.delete(name);
      };
      return file;
    } catch (error) {
      held.delete(name);
      throw error;
    }
  };
  promises.rename = async (from, to) => {
    if (isHeld(String(from))) refuse();
    return rename(from, to);
  };
  promises.rm = async (path, options) => {
    for (let retry = 1; isHeld(String(path)); retry++) {
      if (retry > (options?.maxRetries ?? 0)) refuse();
      await sleep(retry * (options?.retryDelay ?? 100));
    }
    return rm(path, options);
  };
  syncBuiltinESMExports();
}
