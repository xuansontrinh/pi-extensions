import promises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { sep } from "node:path";

const EXCLUSIVE = 0x10000000;
const DELETE_ON_CLOSE = 0x40;

/**
 * Gives the open flags that only Windows knows their meaning elsewhere, for the tests that simulate Windows: an
 * exclusive file admits no second opening, what is open cannot be moved, nor can the directories above it, and a
 * directory opened for deletion goes when it is closed, if it is empty.
 */
if (process.platform !== "win32") {
  const { open, rename, rmdir } = promises;
  const held = new Set<string>();
  const refuse = () => {
    throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
  };

  promises.open = async (path, flags, mode) => {
    const name = String(path);
    if (held.has(name)) refuse();
    if (typeof flags !== "number" || !(flags & EXCLUSIVE)) return open(path, flags, mode);
    held.add(name);
    try {
      const file = await open(path, flags & ~(EXCLUSIVE | DELETE_ON_CLOSE), mode);
      const close = file.close.bind(file);
      let isOpen = true;
      file.close = async () => {
        if (!isOpen) return;
        isOpen = false;
        await close();
        if (flags & DELETE_ON_CLOSE)
          await rmdir(path).catch((error: NodeJS.ErrnoException) => {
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
    if ([...held].some((name) => `${name}${sep}`.startsWith(`${String(from)}${sep}`))) refuse();
    return rename(from, to);
  };
  syncBuiltinESMExports();
}
