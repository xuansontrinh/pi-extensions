import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { resolveTypeScriptImports } from "./resolve-typescript-imports.mjs";

// Cancels a run once it is ready, then leaves the exit to the event loop: it never calls process.exit.
registerHooks({ resolve: resolveTypeScriptImports });

const [serializedOptions, refusedPidFile] = process.argv.slice(2);
const options = JSON.parse(serializedOptions);
const dir = options.cwd;
const { runAgent } = await import("../../src/runner.ts");
const controller = new AbortController();
const running = runAgent({ ...options, signal: controller.signal });
while (!existsSync(join(dir, "ready"))) await sleep(5);

if (refusedPidFile) {
  const refused = Number(readFileSync(join(dir, refusedPidFile), "utf8"));
  const kill = process.kill.bind(process);
  process.kill = (target, signal) => {
    if (Math.abs(target) !== refused || signal === 0) return kill(target, signal);
    throw Object.assign(new Error("operation not permitted"), { code: "EPERM" });
  };
}

const cancelledAt = Date.now();
controller.abort();
const { status } = await running;
const returnedAt = Date.now();
process.on("exit", () =>
  writeFileSync(
    join(dir, "result.json"),
    JSON.stringify({ status, cleanupMs: returnedAt - cancelledAt, lingeredMs: Date.now() - returnedAt }),
  ),
);
