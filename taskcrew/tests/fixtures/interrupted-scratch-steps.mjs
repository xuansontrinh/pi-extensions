import { writeFileSync } from "node:fs";

export { checkAndRetireScratch, listScratchEntries } from "../../src/windows-scratch-steps.ts";

/** Records the retired directory it was about to remove, so a test can tell this interruption from any other exit. */
export function removeRetiredScratch(directory) {
  writeFileSync(process.argv[3], directory);
  process.kill(process.pid, "SIGKILL");
  return new Promise(() => {});
}
