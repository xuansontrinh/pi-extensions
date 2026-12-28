import { describe, expect, it } from "vitest";
import { resolveTask } from "../src/resolve.js";

const baseAgent = {
  name: "scout",
  description: "Maps the codebase",
  instructions: "You scout the repository.",
  source: "global",
  filePath: "/agents/scout.md",
} as const;

const parent = { model: "parent/model", thinkingLevel: "low" } as const;

type Level = "off" | "minimal" | "low" | "medium" | "high" | "xhigh";

function resolve(overrides: {
  task?: { model?: string; thinkingLevel?: Level };
  agent?: { model?: string; thinkingLevel?: Level; tools?: string[] };
  parent?: { model?: string; thinkingLevel?: Level };
}) {
  return resolveTask({
    task: { agent: "scout", task: "Find the entry point.", ...overrides.task },
    agent: { ...baseAgent, ...overrides.agent },
    parent: overrides.parent ?? parent,
  });
}

describe("resolveTask model and thinkingLevel", () => {
  it("prefers the task override over the agent definition and the parent session", () => {
    const resolved = resolve({
      task: { model: "task/model", thinkingLevel: "xhigh" },
      agent: { model: "agent/model", thinkingLevel: "high" },
    });

    expect(resolved).toMatchObject({ model: "task/model", thinkingLevel: "xhigh" });
  });

  it("prefers the agent definition over the parent session when the task sets nothing", () => {
    const resolved = resolve({ agent: { model: "agent/model", thinkingLevel: "high" } });

    expect(resolved).toMatchObject({ model: "agent/model", thinkingLevel: "high" });
  });

  it("falls back to the parent session when neither the task nor the agent sets a value", () => {
    expect(resolve({})).toMatchObject({ model: "parent/model", thinkingLevel: "low" });
  });

  it("resolves model and thinkingLevel independently of each other", () => {
    expect(resolve({ task: { model: "task/model" }, agent: { thinkingLevel: "high" } })).toMatchObject({
      model: "task/model",
      thinkingLevel: "high",
    });
    expect(resolve({ task: { thinkingLevel: "minimal" }, agent: { model: "agent/model" } })).toMatchObject({
      model: "agent/model",
      thinkingLevel: "minimal",
    });
    expect(resolve({ agent: { model: "agent/model" } })).toMatchObject({
      model: "agent/model",
      thinkingLevel: "low",
    });
    expect(resolve({ agent: { thinkingLevel: "high" } })).toMatchObject({
      model: "parent/model",
      thinkingLevel: "high",
    });
  });

  it("treats a task thinkingLevel of off as a value rather than as unset", () => {
    expect(resolve({ task: { thinkingLevel: "off" }, agent: { thinkingLevel: "high" } }).thinkingLevel).toBe("off");
  });

  it("leaves model and thinkingLevel undefined when no layer sets them", () => {
    const resolved = resolve({ parent: {} });

    expect(resolved.model).toBeUndefined();
    expect(resolved.thinkingLevel).toBeUndefined();
  });
});

describe("resolveTask tools", () => {
  it("grants no tools when the agent definition omits them", () => {
    expect(resolve({}).tools).toEqual([]);
  });

  it("grants exactly the built-in tools the agent definition names", () => {
    expect(resolve({ agent: { tools: ["read", "grep", "find", "ls"] } }).tools).toEqual(["read", "grep", "find", "ls"]);
    expect(resolve({ agent: { tools: ["bash", "edit", "write"] } }).tools).toEqual(["bash", "edit", "write"]);
  });

  it("grants no tools when the agent definition names an empty list", () => {
    expect(resolve({ agent: { tools: [] } }).tools).toEqual([]);
  });

  it.each([
    ["an unknown name", "teleport"],
    ["an extension tool", "codemode"],
    ["a wildcard", "*"],
    ["a wildcard pattern", "re*"],
    ["an MCP pattern", "mcp__server__*"],
    ["a relative addition", "+bash"],
    ["a relative removal", "-write"],
    ["a name with different case", "Read"],
  ])("rejects %s and names the offending entry", (_label, tool) => {
    expect(() => resolve({ agent: { tools: ["read", tool] } })).toThrow(tool);
  });

  it("rejects a list of only relative entries instead of adjusting the defaults", () => {
    expect(() => resolve({ agent: { tools: ["+bash", "-write"] } })).toThrow("+bash");
  });
});
