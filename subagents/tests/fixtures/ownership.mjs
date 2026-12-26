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

function start(role, dir, option, { hold = false, env = process.env } = {}) {
  const child = spawn(process.execPath, [self, role, dir, option], {
    detached: true,
    env,
    stdio: ["ignore", hold ? "inherit" : "ignore", hold ? "inherit" : "ignore"],
  });
  writeFileSync(join(dir, `${role}.spawned`), String(child.pid));
  child.unref();
}

function startLeaf(dir, { scrubEnv = false, hold, ignoreTerm = false } = {}) {
  // Windows needs SystemRoot to start node; it is undefined, and so skipped, elsewhere.
  const env = scrubEnv ? { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot } : process.env;
  start("leaf", dir, String(ignoreTerm), { hold, env });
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
      start("intermediate", dir, JSON.stringify(step.holder), { hold: step.holder.hold });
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
