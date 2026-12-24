import { INSTRUCTIONS_READY, readPipeRecord } from "../../src/instruction-pipe.ts";

export async function receiveInstructionPrompt() {
  const { instructions, id } = await readPipeRecord(process.stdin);
  process.stdout.write(
    `${JSON.stringify({ type: "entry_appended", entry: { customType: INSTRUCTIONS_READY, data: id } })}\n`,
  );
  const { message } = await readPipeRecord(process.stdin);
  process.stdin.destroy();
  return { instructions, message };
}
