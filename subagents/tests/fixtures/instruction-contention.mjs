import { createHook } from "node:async_hooks";
import { closeSync, constants, existsSync, openSync, read, readdirSync, readFileSync, writeSync } from "node:fs";
import { registerHooks } from "node:module";
import { join, relative } from "node:path";
import { performance } from "node:perf_hooks";
import { promisify } from "node:util";

registerHooks({
  resolve(specifier, context, next) {
    if (!specifier.startsWith(".") || !context.parentURL?.endsWith(".ts")) return next(specifier, context);
    return next(specifier.replace(/\.js$/, ".ts"), context);
  },
});

const [fifo, scratch, readyFile, optionsJson] = process.argv.slice(2);
const options = JSON.parse(optionsJson);
const { runAgent } = await import("../../src/runner.ts");
const controller = new AbortController();
const fd = openSync(fifo, constants.O_RDWR);
const privateLines = options.agent.instructions.split("\n");
const containingInstructions = () =>
  new Map(
    readdirSync(scratch, { recursive: true, withFileTypes: true }).flatMap((entry) => {
      if (!entry.isFile()) return [];
      const path = join(entry.parentPath, entry.name);
      const content = readFileSync(path, "utf8");
      return privateLines.some((line) => content.includes(line)) ? [[relative(scratch, path), content]] : [];
    }),
  );

let heldRead;
let abortedAt;
let abortTimer;
function holdWorker() {
  heldRead = promisify(read)(fd, Buffer.alloc(1), 0, 1, null);
  abortTimer = setTimeout(() => {
    abortedAt = performance.now();
    controller.abort();
  }, 100);
}

async function releaseWorker() {
  if (!heldRead) return;
  writeSync(fd, Buffer.from("x"));
  await heldRead;
  heldRead = undefined;
}

let pendingWrite;
let writeFinishedBeforeAbort = false;
let handoffFiles = null;
let beforeRelease;
const lateFiles = new Set();
const recordLateFiles = () => {
  for (const [path, content] of containingInstructions()) {
    if (beforeRelease.get(path) !== content) lateFiles.add(path);
  }
};
const writeFinished = Promise.withResolvers();
const hook = createHook({
  init(id, type) {
    if (pendingWrite || handoffFiles || !/^FSREQ/.test(type)) return;
    // Queue the read before Node submits the native write, not before writeFile's abort check.
    if (
      !/WriteFileJob\.emitInitNative|\bat (?:Object\.)?write \(node:(?:internal\/fs\/promises|fs):/.test(
        new Error().stack,
      )
    )
      return;
    pendingWrite = id;
    holdWorker();
  },
  after(id) {
    if (id !== pendingWrite) return;
    writeFinishedBeforeAbort = abortedAt === undefined;
    // Sample before asynchronous cleanup can erase evidence of the write.
    if (beforeRelease) recordLateFiles();
    writeFinished.resolve();
  },
}).enable();

const waitForHandoff = setInterval(() => {
  if (pendingWrite || handoffFiles || !existsSync(readyFile)) return;
  handoffFiles = [...containingInstructions().keys()];
  holdWorker();
}, 10);
try {
  const result = await runAgent({ ...options, signal: controller.signal });
  if (abortedAt === undefined) throw new Error(`runAgent returned before cancellation: ${JSON.stringify(result)}`);
  if (writeFinishedBeforeAbort) throw new Error("The native write was not held through cancellation");
  const elapsedMs = performance.now() - abortedAt;
  beforeRelease = containingInstructions();
  await releaseWorker();
  if (pendingWrite) await writeFinished.promise;
  recordLateFiles();
  console.log(
    JSON.stringify({
      result,
      elapsedMs,
      handoffFiles,
      beforeRelease: [...beforeRelease.keys()],
      lateFiles: [...lateFiles],
    }),
  );
} finally {
  hook.disable();
  clearInterval(waitForHandoff);
  clearTimeout(abortTimer);
  await releaseWorker();
  closeSync(fd);
}
