import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { settingsHome } from "./support/settings.js";
import { makeTempDir, writeFileIn } from "./support/temp-dir.js";

const SETTINGS_FILE = /taskcrew[\\/]settings\.json/;

describe("loadConfig", () => {
  it("uses four concurrent subagents and eight tasks per batch when the file is absent", async () => {
    const agentDir = await makeTempDir();

    expect(await loadConfig({ agentDir })).toMatchObject({ maxConcurrency: 4, maxBatchSize: 8 });
  });

  it("applies both limits from taskcrew/settings.json in the agent directory", async () => {
    const home = await settingsHome({ maxConcurrency: 2, maxBatchSize: 20 });

    expect(await loadConfig(home)).toMatchObject({ maxConcurrency: 2, maxBatchSize: 20 });
  });

  it.each([JSON.stringify({ maxConcurrency: 2, history: { enabled: true, retentionDays: 1 } }), "{ maxConcurrency: "])(
    "neither reads nor changes the former subagents.json with %s",
    async (content) => {
      const agentDir = await makeTempDir();
      const former = await writeFileIn(agentDir, "subagents.json", content);

      expect(await loadConfig({ agentDir })).toEqual({
        maxConcurrency: 4,
        maxBatchSize: 8,
        history: { enabled: false, retentionDays: 14 },
        board: { mode: "compact", maxTasks: "auto", order: "active" },
        commands: { permission: "off", autoBackgroundSeconds: "off" },
      });
      expect(await readFile(former, "utf8")).toBe(content);
    },
  );

  it("keeps the default for a limit the file leaves out", async () => {
    const onlyConcurrency = await settingsHome({ maxConcurrency: 1 });
    const onlyBatch = await settingsHome({ maxBatchSize: 3 });

    expect(await loadConfig(onlyConcurrency)).toMatchObject({ maxConcurrency: 1, maxBatchSize: 8 });
    expect(await loadConfig(onlyBatch)).toMatchObject({ maxConcurrency: 4, maxBatchSize: 3 });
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
    const error = await loadConfig(await settingsHome({ [setting]: value })).then(
      () => undefined,
      (e: unknown) => e,
    );

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain(setting);
    expect((error as Error).message).toMatch(SETTINGS_FILE);
  });

  it("rejects a file that is not valid JSON and names the file", async () => {
    await expect(loadConfig(await settingsHome("{ maxConcurrency: "))).rejects.toThrow(SETTINGS_FILE);
  });

  it("rejects a file whose top level is not an object", async () => {
    await expect(loadConfig(await settingsHome([4, 8]))).rejects.toThrow(SETTINGS_FILE);
  });
});
