import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { agentEnd, assistantEnd, settled } from "../support/pi-events.ts";
import { acknowledgeInstructions } from "./instruction-prompt.mjs";

const dir = process.env.STEERING_FIXTURE_DIR;
const file = (name) => join(dir, name);
const emit = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);
setTimeout(() => process.exit(2), 25_000).unref();

if (existsSync(file("hold-startup"))) {
  writeFileSync(file("starting"), String(process.pid));
  while (!existsSync(file("release-startup"))) await sleep(20);
}

await acknowledgeInstructions();
const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
const response = ({ id, type }, data) => emit({ id, type: "response", command: type, success: true, data });
const concurrent = [];
let task;
let isStreaming = false;
for await (const line of input) {
  const request = JSON.parse(line);
  if (request.type === "get_state") {
    response(request, { isStreaming });
    continue;
  }
  if (request.type === "prompt") {
    task = request.message.replace(/^Task: /, "");
    response(request, { disposition: "started" });
    emit({ type: "agent_start" });
    emit({ type: "turn_start" });
    writeFileSync(file(`${task}.pid`), String(process.pid));
    if (task === "completed") {
      emit(assistantEnd("Already completed."));
      emit(agentEnd());
      emit(settled());
    } else {
      isStreaming = true;
      emit({ type: "tool_execution_start", toolCallId: "fixture-tool", toolName: "read", args: {} });
    }
    continue;
  }
  if (request.type === "abort") {
    response(request);
    break;
  }
  if (request.type !== "steer") continue;
  appendFileSync(file(`${task}.steer`), `${JSON.stringify(request.message)}\n`);
  if (request.message === "exit before replying") process.exit(17);
  if (request.message === "reject this message") {
    emit({ id: request.id, type: "response", command: "steer", success: false, error: `Rejected: ${request.message}` });
  } else if (request.message === "wait for cancellation") {
    continue;
  } else if (request.message === "queue concurrently" || request.message === "handle concurrently") {
    concurrent.push(request);
    if (concurrent.length === 2) {
      for (const pending of concurrent.reverse()) {
        response(pending, { disposition: pending.message === "queue concurrently" ? "queued" : "handled" });
      }
    }
  } else {
    response(request, { disposition: "queued" });
  }
}
