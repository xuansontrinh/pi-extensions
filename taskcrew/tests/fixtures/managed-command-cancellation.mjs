import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { withCommandParent } from "./offline-command-parent.mjs";

const [cwd, agentDir, command, readyFile, partial, cancelLimit] = process.argv.slice(2);
await withCommandParent(cwd, agentDir, async (lifecycle, call) => {
  const receipt = JSON.parse(await call({ command, background: true, timeout: 60 }));
  assert.equal(receipt.background, true);
  const [{ number }] = receipt.tasks;
  const readyBy = Date.now() + 5000;
  while (!existsSync(readyFile) || !lifecycle.inspect(number)?.output.includes(partial)) {
    assert(Date.now() < readyBy, "The owned process tree and partial output must be ready before cancellation");
    await sleep(20);
  }
  const started = performance.now();
  lifecycle.cancel(number);
  const result = await lifecycle.wait(number);
  assert(performance.now() - started < Number(cancelLimit), "Cancellation must return within its cleanup deadline");
  process.stdout.write(JSON.stringify(result));
});
