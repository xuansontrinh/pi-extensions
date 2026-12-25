import { closeSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { spawnDescendant } from "./descendant.mjs";
import { acknowledgeInstructions, receiveInstructionPrompt } from "./instruction-prompt.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function spawnDescendantAndWaitForLeaf(dir) {
  spawnDescendant(dir);
  while (!existsSync(join(dir, "leaf.pid")) || readFileSync(join(dir, "leaf.pid"), "utf8") === "") await sleep(10);
}

const [scenarioPath, ...piArgs] = process.argv.slice(2);
const scenarioDir = dirname(scenarioPath);
const { steps } = JSON.parse(readFileSync(scenarioPath, "utf8"));

const rpc = piArgs[piArgs.indexOf("--mode") + 1] === "rpc";
const stopsEarly = steps.some((step) => "exit" in step || "hang" in step);
const prompt = rpc && !stopsEarly ? await receiveInstructionPrompt() : undefined;
writeFileSync(join(scenarioDir, "pi.pid"), String(process.pid));
writeFileSync(
  join(scenarioDir, "invocation.json"),
  JSON.stringify({
    pid: process.pid,
    cwd: process.cwd(),
    args: piArgs,
    appendSystemPrompt: prompt ? [prompt.instructions] : [],
    task: prompt?.message,
  }),
);

const write = (stream, text) => new Promise((resolve) => stream.write(text, resolve));

for (const step of steps) {
  if ("stdout" in step) await write(process.stdout, step.stdout);
  else if ("stderr" in step) await write(process.stderr, step.stderr);
  else if ("sleep" in step) await sleep(step.sleep);
  else if ("descendant" in step) await spawnDescendantAndWaitForLeaf(scenarioDir);
  else if ("ready" in step) writeFileSync(join(scenarioDir, "ready"), "");
  else if ("acknowledge" in step) await acknowledgeInstructions();
  else if ("closeInputAfter" in step) {
    while (!existsSync(join(scenarioDir, step.closeInputAfter))) await sleep(10);
    // Destroying process.stdin leaves the descriptor open, so the parent's pipe would not break.
    closeSync(0);
  } else if ("hang" in step) await new Promise(() => setInterval(() => {}, 1000));
  else if ("exit" in step) process.exit(step.exit);
}
