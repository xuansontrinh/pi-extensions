import { describe, expect, it } from "vitest";
import { discoverAgents } from "../src/agents.js";
import { resolveTask } from "../src/resolve.js";
import { makeTempDir, writeFileIn } from "./support/temp-dir.js";

const definition = ["---", "name: a", "description: d", "thinkingLevel: max", "---", "", "Body.", ""].join("\n");

async function discover(content: string) {
  const agentDir = await makeTempDir();
  const cwd = await makeTempDir();
  await writeFileIn(agentDir, "agents/a.md", content);
  return discoverAgents({ agentDir, cwd });
}

describe("Pi-native agent definitions", () => {
  it("accepts the max thinkingLevel", async () => {
    const { agents, diagnostics } = await discover(definition);

    expect(diagnostics).toEqual([]);
    expect(agents[0]?.thinkingLevel).toBe("max");
  });

  it("reads a definition that starts with a UTF-8 byte order mark", async () => {
    const { agents, diagnostics } = await discover(`﻿${definition}`);

    expect(diagnostics).toEqual([]);
    expect(agents[0]).toMatchObject({ name: "a", description: "d" });
    expect(agents[0]?.instructions.trim()).toBe("Body.");
  });

  it.each([
    ["empty", '""'],
    ["whitespace-only", '" \\t "'],
  ])("skips a definition with an %s model, which would let Pi choose another one", async (_what, model) => {
    const { agents, diagnostics } = await discover(definition.replace("thinkingLevel: max", `model: ${model}`));

    expect(agents).toEqual([]);
    expect(diagnostics).toEqual([
      { filePath: expect.stringMatching(/a\.md$/), message: "model must be a non-empty string." },
    ]);
  });
});

describe("resolveTask with Pi-native settings", () => {
  const agent = {
    name: "shell",
    description: "Runs commands",
    instructions: "Run commands.",
    source: "global",
    filePath: "/agents/shell.md",
  } as const;

  it("grants the powershell built-in tool when the agent names it", () => {
    const resolved = resolveTask({
      task: { agent: "shell", task: "Run it." },
      agent: { ...agent, tools: ["powershell"] },
      parent: { model: "parent/model", thinkingLevel: "low" },
    });

    expect(resolved.tools).toEqual(["powershell"]);
  });

  it("resolves the max thinkingLevel from a task override", () => {
    const resolved = resolveTask({
      task: { agent: "shell", task: "Run it.", thinkingLevel: "max" },
      agent,
      parent: { model: "parent/model", thinkingLevel: "low" },
    });

    expect(resolved.thinkingLevel).toBe("max");
  });
});
