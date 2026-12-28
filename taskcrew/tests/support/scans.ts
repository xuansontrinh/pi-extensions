import { existsSync, readFileSync } from "node:fs";
import { chmod } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { onTestFinished } from "vitest";
import { makeTempDir, writeFileIn } from "./temp-dir.js";

/**
 * Unix: logs every process scan made through `ps` from now on; the returned function counts them. Sets PATH directly,
 * since `afterEach` would undo a stubbed one before the finish hooks run.
 */
export async function countScans(): Promise<() => number> {
  const dir = await makeTempDir();
  const log = join(dir, "ps.log");
  const path = process.env.PATH;
  const ps = await writeFileIn(dir, "ps", `#!/bin/sh\necho scan >> "${log}"\nPATH="${path}" exec ps "$@"\n`);
  await chmod(ps, 0o755);
  onTestFinished(() => {
    process.env.PATH = path;
  });
  process.env.PATH = `${dir}${delimiter}${path}`;
  return () => (existsSync(log) ? readFileSync(log, "utf8").trimEnd().split("\n").length : 0);
}
