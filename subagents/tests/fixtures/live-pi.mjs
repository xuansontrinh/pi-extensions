import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { receiveInstructionPrompt } from "./instruction-prompt.mjs";

const directory = process.env.LIVE_PI_DIR;
const rpc = process.argv[process.argv.indexOf("--mode") + 1] === "rpc";
const prompt = rpc ? (await receiveInstructionPrompt()).message : process.argv.at(-1);
const task = prompt.replace(/^Task: /, "");
appendFileSync(join(directory, "launches.log"), `${task}\n`);

const usage = { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 120, cost: { total: 0.0421 } };
const thinking = { type: "thinking", thinking: "PRIVATE-THOUGHT" };
const emit = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);
const stream = (assistantMessageEvent) => emit({ type: "message_update", usage, assistantMessageEvent });
const assistantMessage = (content, stopReason, extra = {}) => ({
  type: "message_end",
  message: { role: "assistant", content, stopReason, usage, ...extra },
});

setTimeout(() => process.exit(2), 30_000).unref();

emit({ type: "agent_start" });
emit({ type: "turn_start" });
emit({ type: "message_start", message: { role: "assistant", content: [] } });
stream({ type: "thinking_delta", contentIndex: 0, delta: thinking.thinking });
stream({ type: "text_delta", contentIndex: 1, delta: `Notes for ${task}` });
const toolCall = { type: "toolCall", id: "call-1", name: "grep", arguments: { pattern: "TODO" } };
emit(assistantMessage([thinking, { type: "text", text: `Notes for ${task}` }, toolCall], "toolUse"));
emit({ type: "tool_execution_start", toolCallId: "call-1", toolName: "grep", args: toolCall.arguments });

while (!existsSync(join(directory, "release"))) await sleep(20);

const replyFile = join(directory, "reply.txt");
const reply = existsSync(replyFile) ? readFileSync(replyFile, "utf8") : `Final notes for ${task}`;
emit({ type: "tool_execution_end", toolCallId: "call-1", toolName: "grep", isError: false });
emit({ type: "turn_start" });
emit({ type: "message_start", message: { role: "assistant", content: [] } });
emit(assistantMessage([thinking, { type: "text", text: reply }], "stop", { model: "live-model" }));
emit({ type: "agent_end", messages: [], willRetry: false });
emit({ type: "agent_settled", aborted: false });
