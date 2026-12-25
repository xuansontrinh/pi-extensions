import { PassThrough, Readable } from "node:stream";
import { expect, it } from "vitest";
import { INSTRUCTION_FRAME, readPipeRecord } from "../src/instruction-pipe.js";

it("reads a split UTF-8 frame without closing the pipe for the next reader", async () => {
  const input = new PassThrough();
  const record = { type: INSTRUCTION_FRAME, instructions: 'Å\n{"type":"prompt"}' };
  const frame = Buffer.from(`${JSON.stringify(record)}\n`);
  const split = frame.indexOf("Å") + 1;
  const reading = readPipeRecord(input);
  input.write(frame.subarray(0, split));
  await Promise.resolve();
  input.write(frame.subarray(split));

  await expect(reading).resolves.toEqual(record);
  expect(input.destroyed).toBe(false);
  input.end('{"type":"prompt"}\n');
  await expect(readPipeRecord(input)).resolves.toEqual({ type: "prompt" });
});

it("does not accept an unterminated record on EOF", async () => {
  const input = Readable.from([Buffer.from(JSON.stringify({ type: INSTRUCTION_FRAME }))]);

  await expect(readPipeRecord(input)).rejects.toThrow(/before the end of the record/);
});
