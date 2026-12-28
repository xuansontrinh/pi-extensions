import { INSTRUCTIONS_READY, readPipeRecord } from "../../src/instruction-pipe.ts";

export async function acknowledgeInstructions() {
  const { instructions, id } = await readPipeRecord(process.stdin);
  process.stdout.write(
    `${JSON.stringify({ type: "entry_appended", entry: { customType: INSTRUCTIONS_READY, data: id } })}\n`,
  );
  return instructions;
}

export async function receiveInstructionPrompt({ keepInputOpen = false } = {}) {
  const instructions = await acknowledgeInstructions();
  const { id: promptId, message } = await readPipeRecord(process.stdin);
  if (!keepInputOpen) process.stdin.destroy();
  return { instructions, id: promptId, message };
}
