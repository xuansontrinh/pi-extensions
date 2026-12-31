import { readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { createCommandLogStore } from "../src/command-logs.js";
import { COMMAND_OUTPUT_LIMITS, createCommandOutput } from "../src/command-output.js";
import { isolateTempDir } from "./support/isolated-run.js";

afterEach(() => vi.unstubAllEnvs());

async function captureWithLimit(perCommand: number) {
  await isolateTempDir();
  const logs = createCommandLogStore({ perSession: COMMAND_OUTPUT_LIMITS.perSession, perCommand });
  onTestFinished(logs.dispose);
  return createCommandOutput(logs);
}

it("reports failed shutdown cleanup without removing an unverified directory", async () => {
  const temp = await isolateTempDir();
  const logs = createCommandLogStore(COMMAND_OUTPUT_LIMITS);
  const log = await logs.create();
  log?.complete();
  expect(log).toBeDefined();
  const dir = join(temp, (await readdir(temp))[0]!);
  await writeFile(join(dir, "unexpected"), "not a log");
  await expect(logs.dispose()).rejects.toThrow("Could not verify temporary command storage");
  expect(await readdir(dir)).toContain("unexpected");
});

it("uses line numbers across empty lines and a final line without a newline", () => {
  const capture = createCommandOutput(createCommandLogStore(COMMAND_OUTPUT_LIMITS));
  capture.append("\nfirst\n\n");
  expect(capture.page(1, 1)).toMatchObject({ text: "", from: 1, to: 1, total: 3, nextOffset: 2 });
  capture.append("last");
  expect(capture.page(undefined, 2)).toMatchObject({ text: "\nlast", from: 3, to: 4, total: 4 });
  expect(capture.page(5, 1)).toMatchObject({ text: "", from: undefined, total: 4, nextOffset: undefined });
});

it("distinguishes a clipped excerpt from inspector overflow", () => {
  const capture = createCommandOutput(createCommandLogStore(COMMAND_OUTPUT_LIMITS));
  capture.append("1\n2\n3\n4\n5\n6");
  expect(capture.info).toMatchObject({ truncated: false, moreAvailable: false });
  expect(capture.excerpt(true)).toMatchObject({ truncated: true, moreAvailable: true });
  expect(capture.excerpt(false)).toMatchObject({ truncated: false, moreAvailable: false });
});

it("does not report inspector overflow as truncation of a complete retained page", async () => {
  const capture = await captureWithLimit(COMMAND_OUTPUT_LIMITS.perCommand);
  await capture.append("a\n".repeat(COMMAND_OUTPUT_LIMITS.recentLines + 1));
  expect(capture.info.truncated).toBe(true);
  expect(capture.page(1, 1)).toMatchObject({ text: "a", truncated: false, moreAvailable: true, nextOffset: 2 });
});

it("continues across an unavailable line range without renumbering recent output", async () => {
  const capture = await captureWithLimit(2);
  await capture.append("a\nb\nc\n" + "d\n".repeat(COMMAND_OUTPUT_LIMITS.recentLines));
  expect(capture.page(1, 100)).toMatchObject({ text: "a", from: 1, to: 1, gap: true, nextOffset: 4 });
  expect(capture.page(2, 1)).toMatchObject({ text: "", missing: true, from: undefined, nextOffset: 4 });
  expect(capture.page(4, 1)).toMatchObject({ text: "d", from: 4, to: 4, total: 2003, nextOffset: 5 });
});

it("does not split a Unicode character at a log or page boundary", async () => {
  const capture = await captureWithLimit(12);
  await capture.append(`a\n${"😀".repeat(16_000)}\nlast\n`);
  expect(capture.page(2, 1)).toMatchObject({ text: "😀😀", from: 2, to: 2, longLineTruncated: true, nextOffset: 3 });
  expect(capture.page(undefined, 1)).toMatchObject({ text: "last", from: 3, to: 3 });

  const short = createCommandOutput(createCommandLogStore(COMMAND_OUTPUT_LIMITS));
  short.append("a" + "😀".repeat(COMMAND_OUTPUT_LIMITS.pageChars) + "b");
  for (const offset of [1, undefined]) {
    expect(short.page(offset, 1)).toMatchObject({
      moreAvailable: true,
      nextOffset: undefined,
      longLineTruncated: true,
    });
  }
  expect(short.page(1, 1).text).toMatch(/^a(?:😀)+$/u);
  expect(short.page(undefined, 1).text).toMatch(/^(?:😀)+b$/u);
});
