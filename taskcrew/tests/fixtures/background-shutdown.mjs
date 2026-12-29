import assert from "node:assert/strict";
import { once } from "node:events";
import { setImmediate as nextTurn } from "node:timers/promises";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { createTaskLifecycle } = await jiti.import("../../src/lifecycle.ts");
const { createTaskBoard } = await jiti.import("../../src/tool.ts");
const lifecycle = createTaskLifecycle({ board: createTaskBoard(), cleanupTimeoutMs: 2_000 });
const started = Promise.withResolvers();
let cleaned = false;
const task = lifecycle.start({
  kind: "shell",
  background: true,
  deadline: Date.now() + 60_000,
  async run({ signal, onStart }) {
    const resource = setInterval(() => {}, 1_000);
    try {
      onStart();
      started.resolve();
      if (!signal.aborted) await once(signal, "abort");
      await nextTurn();
      return { status: "cancelled", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 } };
    } finally {
      clearInterval(resource);
      cleaned = true;
    }
  },
});

await Promise.all([started.promise, task.response]);
await lifecycle.shutdown();
assert.equal(cleaned, true);
assert.equal((await lifecycle.wait(task.number)).status, "cancelled");
