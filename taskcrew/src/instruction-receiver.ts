import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  BLANK_PROFILE_FRAME,
  INSTRUCTION_FAILURE_EXIT_CODE,
  INSTRUCTION_FRAME,
  INSTRUCTIONS_READY,
  readPipeRecord,
} from "./instruction-pipe.js";
import { RUN_MARKER_VARIABLE } from "./process-ownership.js";

export default function instructionReceiver(pi: ExtensionAPI) {
  const marker = process.env[RUN_MARKER_VARIABLE];
  if (!marker) return;

  pi.on("session_start", async (_event, ctx) => {
    if (ctx.mode !== "rpc") return;
    try {
      const frame = await readPipeRecord(process.stdin);
      if (frame?.id !== marker) throw new Error("Invalid instruction frame");
      if (frame.type !== BLANK_PROFILE_FRAME) {
        const { instructions } = frame;
        if (frame.type !== INSTRUCTION_FRAME || typeof instructions !== "string" || !instructions.trim()) {
          throw new Error("Invalid instruction frame");
        }
        pi.on("before_agent_start", (event) => {
          try {
            event.systemPromptOptions.appendSystemPrompt = instructions;
          } catch {
            // Pi can report a hook exception and continue to the model without the instructions.
            process.exit(INSTRUCTION_FAILURE_EXIT_CODE);
          }
        });
      }
      pi.appendEntry(INSTRUCTIONS_READY, marker);
    } catch {
      process.exit(INSTRUCTION_FAILURE_EXIT_CODE);
    }
  });
}
