import { chmod, readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { loadConfig, saveConfig, type SettingsChange } from "../src/config.js";
import { settingsHome } from "./support/settings.js";
import { makeTempDir } from "./support/temp-dir.js";

it("defaults crew member execution to Background when there is no settings file", async () => {
  expect(await loadConfig({ agentDir: await makeTempDir() })).toMatchObject({ subagentExecution: "background" });
});

it("defaults crew member execution to Background in existing settings without the preference", async () => {
  const home = await settingsHome({ maxBatchSize: 3 });
  expect(await loadConfig(home)).toMatchObject({ maxBatchSize: 3, subagentExecution: "background" });
});

it("saves and reloads both execution preferences without changing unrelated settings", async () => {
  const settings = { maxConcurrency: 2, board: { mode: "full" }, other: { keep: true } };
  const { agentDir, file } = await settingsHome(settings);
  for (const subagentExecution of ["foreground", "background"] as const) {
    const change = { subagentExecution } as SettingsChange;
    await expect.soft(saveConfig({ agentDir, change })).resolves.toMatchObject({ subagentExecution });
    expect.soft(JSON.parse(await readFile(file, "utf8"))).toEqual({ ...settings, subagentExecution });
    await expect.soft(loadConfig({ agentDir })).resolves.toMatchObject({ subagentExecution });
  }
});

it.each(["Background", "auto", "", true, null, 1, {}])(
  "rejects %j as the execution preference on load and on save",
  async (subagentExecution) => {
    const invalid = await settingsHome({ subagentExecution });
    const valid = await settingsHome({ maxConcurrency: 2 });
    const before = await readFile(valid.file, "utf8");
    const diagnostic = /subagentExecution/;

    await expect.soft(loadConfig(invalid)).rejects.toThrow(diagnostic);
    await expect
      .soft(saveConfig({ ...valid, change: { subagentExecution } as SettingsChange }))
      .rejects.toThrow(diagnostic);
    expect(await readFile(valid.file, "utf8")).toBe(before);
  },
);

it.skipIf(process.platform === "win32")(
  "reads the execution preference under the same trust rules as crew limits and refuses an unsafe save",
  async () => {
    const home = await settingsHome({ maxConcurrency: 2, subagentExecution: "foreground" });
    const before = await readFile(home.file, "utf8");
    await chmod(home.file, 0o666);
    const problems: string[] = [];
    const change = { subagentExecution: "background" } as SettingsChange;

    expect.soft(await loadConfig({ ...home, onUntrusted: (problem) => problems.push(problem) })).toMatchObject({
      maxConcurrency: 2,
      subagentExecution: "foreground",
    });
    expect(problems).toEqual([`other users can change ${home.file}`]);
    await expect(saveConfig({ ...home, change })).rejects.toThrow(/other users can change/);
    expect(await readFile(home.file, "utf8")).toBe(before);
  },
);
