import { join } from "node:path";
import { DefaultResourceLoader, parseArgs } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { discoverAgents } from "../src/agents.js";
import { resolveTask } from "../src/resolve.js";
import { runAgent } from "../src/runner.js";
import { localPi, localReply, messageText } from "./support/local-pi.js";
import { suiteTimeout } from "./support/ownership.js";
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

describe("Pi system prompt inputs", () => {
  it("treats a nonexistent append-prompt path as literal text, including the stdin marker", async () => {
    const cwd = await makeTempDir();
    const missing = join(cwd, "missing.md");
    const { appendSystemPrompt = [] } = parseArgs(["--append-system-prompt", missing, "--append-system-prompt", "-"]);
    const loader = new DefaultResourceLoader({ cwd, agentDir: cwd, noExtensions: true, appendSystemPrompt });

    await loader.reload();

    expect(loader.getAppendSystemPrompt()).toEqual([missing, "-"]);
  });

  it("appends SDK-provided instructions without resolving their text as a path", async () => {
    const cwd = await makeTempDir();
    const path = await writeFileIn(cwd, "other.md", "Not the instructions.");
    const loader = new DefaultResourceLoader({
      cwd,
      agentDir: cwd,
      noExtensions: true,
      appendSystemPromptOverride: (base) => [...base, path],
    });

    await loader.reload();

    expect(loader.getAppendSystemPrompt()).toEqual([path]);
  });
});

describe("Pi requests from delegated tasks", () => {
  afterEach(() => vi.unstubAllEnvs());

  const body = "Dummy agent instructions: first line.\nDummy agent instructions: second line.";
  const task = "Check the sample results.\nReport any discrepancies.";
  const projectAppend = "Project append marker.";
  const globalAppend = "Global append marker.";
  const projectContext = "Project AGENTS context marker.";
  const globalContext = "Global AGENTS context marker.";
  const systemBase = "Use this custom base system prompt.";

  it.each([
    ["nonblank instructions suppress project APPEND_SYSTEM.md", body, true, body],
    ["nonblank instructions suppress global APPEND_SYSTEM.md", body, false, body],
    ["blank instructions discover project APPEND_SYSTEM.md first", " \n\t", true, projectAppend],
    ["blank instructions discover global APPEND_SYSTEM.md without a project file", "", false, globalAppend],
  ] as const)(
    "%s and leave the task and AGENTS.md intact",
    suiteTimeout,
    async (_description, instructions, hasProjectAppend, expected) => {
      const { dir, agentDir, options, requests } = await localPi();
      await writeFileIn(agentDir, "SYSTEM.md", systemBase);
      await writeFileIn(agentDir, "APPEND_SYSTEM.md", globalAppend);
      await writeFileIn(agentDir, "AGENTS.md", globalContext);
      await writeFileIn(dir, "AGENTS.md", projectContext);
      if (hasProjectAppend) await writeFileIn(dir, ".pi/APPEND_SYSTEM.md", projectAppend);

      const result = await runAgent({ ...options, task, agent: { ...options.agent, instructions } });

      expect(result).toMatchObject({ status: "completed", output: localReply });
      expect(requests).toHaveLength(1);
      const system = messageText(requests[0]!, "system").join("\n");
      for (const text of [systemBase, projectContext, globalContext, expected]) expect(system).toContain(text);
      for (const text of [body, projectAppend, globalAppend].filter((text) => text !== expected)) {
        expect(system).not.toContain(text);
      }
      expect(messageText(requests[0]!, "user")).toEqual([`Task: ${task}`]);
      expect(requests[0]!.messages.map(({ role }) => role)).toEqual(["system", "user"]);
    },
  );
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
