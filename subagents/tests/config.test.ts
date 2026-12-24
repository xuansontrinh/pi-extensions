import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { makeTempDir, writeFileIn } from "./support/temp-dir.js";

async function agentDirWithConfig(content: string): Promise<string> {
  const agentDir = await makeTempDir();
  await writeFileIn(agentDir, "subagents.json", content);
  return agentDir;
}

describe("loadConfig", () => {
  it("uses four concurrent subagents and eight tasks per batch when the file is absent", async () => {
    const agentDir = await makeTempDir();

    expect(await loadConfig({ agentDir })).toEqual({ maxConcurrency: 4, maxBatchSize: 8 });
  });

  it("applies both limits from subagents.json in the agent directory", async () => {
    const agentDir = await agentDirWithConfig(JSON.stringify({ maxConcurrency: 2, maxBatchSize: 20 }));

    expect(await loadConfig({ agentDir })).toEqual({ maxConcurrency: 2, maxBatchSize: 20 });
  });

  it("keeps the default for a limit the file leaves out", async () => {
    const onlyConcurrency = await agentDirWithConfig(JSON.stringify({ maxConcurrency: 1 }));
    const onlyBatch = await agentDirWithConfig(JSON.stringify({ maxBatchSize: 3 }));

    expect(await loadConfig({ agentDir: onlyConcurrency })).toEqual({ maxConcurrency: 1, maxBatchSize: 8 });
    expect(await loadConfig({ agentDir: onlyBatch })).toEqual({ maxConcurrency: 4, maxBatchSize: 3 });
  });

  it.each([
    ["maxConcurrency", 0],
    ["maxConcurrency", -1],
    ["maxConcurrency", 1.5],
    ["maxConcurrency", "4"],
    ["maxConcurrency", null],
    ["maxBatchSize", 0],
    ["maxBatchSize", -3],
    ["maxBatchSize", 2.5],
    ["maxBatchSize", "8"],
    ["maxBatchSize", true],
  ])("rejects %s set to %j and names the setting and the file", async (setting, value) => {
    const agentDir = await agentDirWithConfig(JSON.stringify({ [setting]: value }));

    const error = await loadConfig({ agentDir }).then(
      () => undefined,
      (e: unknown) => e,
    );

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain(setting);
    expect((error as Error).message).toContain("subagents.json");
  });

  it("rejects a file that is not valid JSON and names the file", async () => {
    const agentDir = await agentDirWithConfig("{ maxConcurrency: ");

    await expect(loadConfig({ agentDir })).rejects.toThrow(/subagents\.json/);
  });

  it("rejects a file whose top level is not an object", async () => {
    const agentDir = await agentDirWithConfig("[4, 8]");

    await expect(loadConfig({ agentDir })).rejects.toThrow(/subagents\.json/);
  });
});
