import { chmod, copyFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { pathToFileURL } from "node:url";
import { vi } from "vitest";
import { assistantEnd, jsonl } from "./pi-events.js";
import { shellQuote } from "./shell-quote.js";
import type { Step } from "./stand-in-pi.js";
import { makeTempDir, writeFileIn } from "./temp-dir.js";

export const exitsDuringCleanup: Step[] = [
  { stdout: jsonl(assistantEnd("Half an answer")) },
  { ready: true },
  { sleep: 300 },
  { exit: 0 },
];

/**
 * Puts a slow stand-in for the process-tree tool (`ps` on Unix, `taskkill` on Windows) first on PATH. Windows spawns
 * only `.exe` files, so there the tool is a copy of node and the preload, loaded through NODE_OPTIONS, ignores every
 * other node process.
 */
export async function stubTerminationTool(
  outcome: "succeeds" | "fails",
  finishedFile: string,
  afterExitFile?: string,
): Promise<void> {
  const windows = process.platform === "win32";
  const dir = await makeTempDir();
  const preload = await writeFileIn(
    dir,
    "slow-termination-tool.mjs",
    `import { existsSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
if (${windows ? 'basename(process.execPath).toLowerCase() === "taskkill.exe"' : "true"}) {
  const afterExit = ${JSON.stringify(afterExitFile)};
  if (afterExit) {
    const deadline = AbortSignal.timeout(2000);
    while (!existsSync(afterExit)) await delay(10, undefined, { signal: deadline });
  } else {
    await delay(1000);
  }
  writeFileSync(${JSON.stringify(finishedFile)}, "");
  process.exit(${outcome === "succeeds" ? 0 : 1});
}
`,
  );
  if (windows) {
    await copyFile(process.execPath, join(dir, "taskkill.exe"));
    vi.stubEnv("NODE_OPTIONS", `--import=${pathToFileURL(preload).href}`);
  } else {
    const tool = await writeFileIn(
      dir,
      "ps",
      `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(preload)}\n`,
    );
    await chmod(tool, 0o755);
  }
  vi.stubEnv("PATH", `${dir}${delimiter}${process.env.PATH}`);
}
