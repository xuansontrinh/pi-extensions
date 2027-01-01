import type { Readable, Writable } from "node:stream";

// Without the receiver, Pi's RPC reader rejects this command instead of treating its text as a prompt.
export const INSTRUCTION_FRAME = "pi_subagents_instructions";
export const BLANK_PROFILE_FRAME = "pi_subagents_blank_profile";
export const INSTRUCTIONS_READY = "pi-subagents-instructions-ready";
export const INSTRUCTION_FAILURE_EXIT_CODE = 78;

export function writePipeRecord(input: Writable, record: object): void {
  input.write(`${JSON.stringify(record)}\n`);
}

export async function readPipeRecord(input: Readable) {
  const chunks: Buffer[] = [];
  // The next reader (Pi's RPC loop) needs this pipe after the receiver has consumed the first line.
  for await (const chunk of input.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    chunks.push(chunk);
    if (chunk.includes(0x0a)) return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  }
  throw new Error("The instruction pipe closed before the end of the record");
}
