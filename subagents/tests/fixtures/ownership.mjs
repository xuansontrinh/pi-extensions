import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const self = fileURLToPath(import.meta.url);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const exists = (dir, name) => existsSync(join(dir, name)) && readFileSync(join(dir, name), "utf8") !== "";

async function waitFor(dir, name) {
  while (!exists(dir, name)) await sleep(10);
}

function startLeaf(dir, { scrubEnv = false, hold = false, ignoreTerm = false } = {}) {
  spawn(process.execPath, [self, "leaf", dir, String(ignoreTerm)], {
    detached: true,
    // Windows needs SystemRoot to start node; it is undefined, and so skipped, elsewhere.
    env: scrubEnv ? { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot } : process.env,
    stdio: ["ignore", hold ? "inherit" : "ignore", hold ? "inherit" : "ignore"],
  }).unref();
}

const [role, ...args] = process.argv.slice(2);

if (role === "leaf") {
  const [dir, ignoreTerm] = args;
  if (ignoreTerm === "true") process.on("SIGTERM", () => {});
  writeFileSync(join(dir, "leaf.pid"), String(process.pid));
  setInterval(() => {}, 1000);
} else if (role === "intermediate") {
  const [dir, options] = args;
  writeFileSync(join(dir, "intermediate.pid"), String(process.pid));
  const { lingerMs = 0, ...leafOptions } = JSON.parse(options);
  startLeaf(dir, leafOptions);
  await waitFor(dir, "leaf.pid");
  await sleep(lingerMs);
  writeFileSync(join(dir, "intermediate-exited"), "x");
  process.exit(0);
} else {
  const scenarioPath = role;
  const dir = dirname(scenarioPath);
  const { steps } = JSON.parse(readFileSync(scenarioPath, "utf8"));
  writeFileSync(join(dir, "pi.pid"), String(process.pid));

  const write = (stream, text) => new Promise((resolve) => stream.write(text, resolve));

  for (const step of steps) {
    if ("stdout" in step) await write(process.stdout, step.stdout);
    else if ("holder" in step) {
      const { hold = false } = step.holder;
      spawn(process.execPath, [self, "intermediate", dir, JSON.stringify(step.holder)], {
        detached: true,
        stdio: ["ignore", hold ? "inherit" : "ignore", hold ? "inherit" : "ignore"],
      }).unref();
      await waitFor(dir, "intermediate-exited");
    } else if ("spawnOnTerm" in step) {
      process.on("SIGTERM", async () => {
        startLeaf(dir);
        await waitFor(dir, "leaf.pid");
        process.exit(0);
      });
    } else if ("ready" in step) writeFileSync(join(dir, "ready"), "");
    else if ("hang" in step) await new Promise(() => setInterval(() => {}, 1000));
  }
}
