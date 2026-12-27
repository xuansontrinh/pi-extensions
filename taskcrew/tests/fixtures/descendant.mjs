import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const leaf = fileURLToPath(new URL("./leaf.mjs", import.meta.url));

// Starts a shell whose child is a long-running process, the way Pi's bash tool runs a command.
// Records both pids in `dir`. On Unix the shell leads its own process group unless `sameGroup` is set.
export function spawnDescendant(dir, { sameGroup = false } = {}) {
  const command = [process.execPath, leaf, join(dir, "leaf.pid")];
  const shell =
    process.platform === "win32"
      ? spawn("cmd.exe", ["/d", "/s", "/c", `"${command.map((part) => `"${part}"`).join(" ")}"`], {
          stdio: "ignore",
          windowsVerbatimArguments: true,
        })
      : spawn("sh", ["-c", '"$0" "$1" "$2" & wait', ...command], { detached: !sameGroup, stdio: "ignore" });
  shell.unref();
  writeFileSync(join(dir, "shell.pid"), String(shell.pid));
}
