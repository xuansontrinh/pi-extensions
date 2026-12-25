import { describe, expect, it, vi } from "vitest";
import { discoverAgents, resolveAgent } from "../src/agents.js";
import { makeTempDir, writeFileIn } from "./support/temp-dir.js";

function agentMarkdown(frontmatter: string[], body = "Follow the instructions."): string {
  return ["---", ...frontmatter, "---", "", body, ""].join("\n");
}

async function setup(files: { global?: Record<string, string>; project?: Record<string, string> }) {
  const agentDir = await makeTempDir();
  const cwd = await makeTempDir();
  const paths: Record<string, string> = {};
  for (const [file, content] of Object.entries(files.global ?? {})) {
    paths[`global:${file}`] = await writeFileIn(agentDir, `agents/${file}`, content);
  }
  for (const [file, content] of Object.entries(files.project ?? {})) {
    paths[`project:${file}`] = await writeFileIn(cwd, `.pi/agents/${file}`, content);
  }
  return { agentDir, cwd, paths };
}

describe("discoverAgents", () => {
  it("reads every definition field from a global agent", async () => {
    const { agentDir, cwd, paths } = await setup({
      global: {
        "scout.md": agentMarkdown(
          [
            "name: scout",
            "description: Maps the codebase",
            "model: anthropic/claude-sonnet-4-5",
            "thinkingLevel: high",
            "tools: [read, grep]",
          ],
          "You scout the repository.",
        ),
      },
    });

    const { agents, diagnostics } = await discoverAgents({ agentDir, cwd });

    expect(diagnostics).toEqual([]);
    expect(agents).toHaveLength(1);
    expect(agents[0]).toMatchObject({
      name: "scout",
      description: "Maps the codebase",
      source: "global",
      filePath: paths["global:scout.md"],
      model: "anthropic/claude-sonnet-4-5",
      thinkingLevel: "high",
      tools: ["read", "grep"],
    });
    expect(agents[0]?.instructions.trim()).toBe("You scout the repository.");
  });

  it("reads tools written as a comma-separated string", async () => {
    const { agentDir, cwd } = await setup({
      global: { "a.md": agentMarkdown(["name: a", "description: d", "tools: read, bash"]) },
    });

    const { agents } = await discoverAgents({ agentDir, cwd });

    expect(agents[0]?.tools).toEqual(["read", "bash"]);
  });

  it("leaves model, thinkingLevel and tools undefined when the definition omits them", async () => {
    const { agentDir, cwd } = await setup({
      global: { "a.md": agentMarkdown(["name: a", "description: d"]) },
    });

    const { agents } = await discoverAgents({ agentDir, cwd });

    expect(agents[0]?.model).toBeUndefined();
    expect(agents[0]?.thinkingLevel).toBeUndefined();
    expect(agents[0]?.tools).toBeUndefined();
  });

  it("reads extension sources from frontmatter without resolving them during discovery", async () => {
    const extensions = ["./guard.ts", "npm:@example/guard@1.2.3", "git:github.com/example/pi-guard@v1"];
    const { agentDir, cwd } = await setup({
      global: { "a.md": agentMarkdown(["name: a", "description: d", `extensions: ${JSON.stringify(extensions)}`]) },
    });

    const { agents, diagnostics } = await discoverAgents({ agentDir, cwd });

    expect(diagnostics).toEqual([]);
    expect(agents[0]).toMatchObject({ extensions });
  });

  it.each([
    ["a scalar", "./guard.ts", /(?:list|array)/i],
    ["null", "null", /(?:list|array)/i],
    ["a mapping", "{guard: ./guard.ts}", /(?:list|array)/i],
    ["a number in a list", "[./guard.ts, 42]", /string/i],
    ["an empty string in a list", '[./guard.ts, ""]', /non[- ]?empty|blank/i],
    ["a whitespace-only string in a list", '[./guard.ts, "  "]', /non[- ]?empty|blank/i],
  ])(
    "skips a definition with %s as its extension declaration and says how to fix it",
    async (_case, value, expected) => {
      const { agentDir, cwd, paths } = await setup({
        global: {
          "broken.md": agentMarkdown(["name: broken", "description: d", `extensions: ${value}`]),
          "good.md": agentMarkdown(["name: good", "description: d"]),
        },
      });

      const { agents, diagnostics } = await discoverAgents({ agentDir, cwd });

      expect.soft(agents.map((agent) => agent.name)).toEqual(["good"]);
      expect(diagnostics).toHaveLength(1);
      expect(diagnostics[0]).toMatchObject({ filePath: paths["global:broken.md"] });
      expect(diagnostics[0]?.message).toMatch(/extensions/i);
      expect(diagnostics[0]?.message).toMatch(expected);
    },
  );

  it("finds project agents in .pi/agents of the working directory", async () => {
    const { agentDir, cwd, paths } = await setup({
      project: { "review.md": agentMarkdown(["name: review", "description: Reviews diffs"]) },
    });

    const { agents } = await discoverAgents({ agentDir, cwd });

    expect(agents).toHaveLength(1);
    expect(agents[0]).toMatchObject({
      name: "review",
      source: "project",
      filePath: paths["project:review.md"],
    });
  });

  it("lists a project agent and a global agent that share a name as two definitions", async () => {
    const { agentDir, cwd } = await setup({
      global: { "scout.md": agentMarkdown(["name: scout", "description: global one"]) },
      project: { "scout.md": agentMarkdown(["name: scout", "description: project one"]) },
    });

    const { agents } = await discoverAgents({ agentDir, cwd });

    expect(agents.map((agent) => [agent.name, agent.source])).toEqual(
      expect.arrayContaining([
        ["scout", "global"],
        ["scout", "project"],
      ]),
    );
    expect(agents).toHaveLength(2);
  });

  it("returns no agents and no diagnostics when neither directory exists", async () => {
    const { agentDir, cwd } = await setup({});

    expect(await discoverAgents({ agentDir, cwd })).toMatchObject({ agents: [], diagnostics: [] });
  });

  it("ignores files that are not Markdown", async () => {
    const { agentDir, cwd } = await setup({
      global: { "notes.txt": agentMarkdown(["name: notes", "description: d"]) },
    });

    expect(await discoverAgents({ agentDir, cwd })).toMatchObject({ agents: [], diagnostics: [] });
  });

  it.each(["off", "minimal", "low", "medium", "high", "xhigh"])("accepts thinkingLevel %s", async (level) => {
    const { agentDir, cwd } = await setup({
      global: { "a.md": agentMarkdown(["name: a", "description: d", `thinkingLevel: ${level}`]) },
    });

    const { agents, diagnostics } = await discoverAgents({ agentDir, cwd });

    expect(diagnostics).toEqual([]);
    expect(agents[0]?.thinkingLevel).toBe(level);
  });

  it("does not read a thinking field as thinkingLevel", async () => {
    const { agentDir, cwd } = await setup({
      global: { "a.md": agentMarkdown(["name: a", "description: d", "thinking: high"]) },
    });

    const { agents } = await discoverAgents({ agentDir, cwd });

    expect(agents).toHaveLength(1);
    expect(agents[0]?.thinkingLevel).toBeUndefined();
  });

  it.each([
    ["has no frontmatter", "Just a body.\n", /frontmatter/i],
    ["has no name", agentMarkdown(["description: d"]), /name/],
    ["has no description", agentMarkdown(["name: a"]), /description/],
    [
      "has frontmatter that is not valid YAML",
      agentMarkdown(["name: [unclosed", "description: d"]),
      /frontmatter|yaml/i,
    ],
    [
      "has an unknown thinkingLevel",
      agentMarkdown(["name: a", "description: d", "thinkingLevel: extreme"]),
      /thinkingLevel/,
    ],
    [
      "has tools that are neither a list nor a string",
      agentMarkdown(["name: a", "description: d", "tools: 5"]),
      /tools/,
    ],
  ])("reports a definition that %s with its file path and skips it", async (_label, content, message) => {
    const { agentDir, cwd, paths } = await setup({
      global: {
        "broken.md": content,
        "good.md": agentMarkdown(["name: good", "description: fine"]),
      },
    });

    const { agents, diagnostics } = await discoverAgents({ agentDir, cwd });

    expect(agents.map((agent) => agent.name)).toEqual(["good"]);
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.filePath).toBe(paths["global:broken.md"]);
    expect(diagnostics[0]?.message).toMatch(message);
  });

  it("lists the accepted thinking levels when a definition names an unknown one", async () => {
    const { agentDir, cwd } = await setup({
      global: { "a.md": agentMarkdown(["name: a", "description: d", "thinkingLevel: extreme"]) },
    });

    const { diagnostics } = await discoverAgents({ agentDir, cwd });

    expect(diagnostics[0]?.message).toMatch(/extreme/);
    expect(diagnostics[0]?.message).toMatch(/minimal.*low.*medium.*high/s);
  });
});

describe("resolveAgent", () => {
  const globalScout = agentMarkdown(["name: scout", "description: global scout"], "Global instructions.");
  const projectScout = agentMarkdown(["name: scout", "description: project scout"], "Project instructions.");
  const projectReview = agentMarkdown(["name: review", "description: project review"]);

  const projectAgentCases = [
    ["a project-only agent", { project: { "review.md": projectReview } }, "review"],
    [
      "a project agent overriding a global one",
      { global: { "scout.md": globalScout }, project: { "scout.md": projectScout } },
      "scout",
    ],
  ] as const;
  const approvalRequired = (name: string) => new RegExp(`${name}.*approv|approv.*${name}`, "is");

  async function discovery(files: Parameters<typeof setup>[0]) {
    const { agentDir, cwd, paths } = await setup(files);
    return { discovery: await discoverAgents({ agentDir, cwd }), paths };
  }

  it("resolves a global agent without approval while the project is unconfirmed", async () => {
    const { discovery: found } = await discovery({
      global: { "scout.md": globalScout },
      project: { "review.md": projectReview },
    });
    const approve = vi.fn(async () => true);

    const agent = await resolveAgent({ name: "scout", discovery: found, projectTrust: "unconfirmed", approve });

    expect(agent).toMatchObject({ name: "scout", source: "global" });
    expect(approve).not.toHaveBeenCalled();
  });

  it("resolves a project agent without approval when the project is explicitly trusted", async () => {
    const { discovery: found, paths } = await discovery({ project: { "review.md": projectReview } });
    const approve = vi.fn(async () => true);

    const agent = await resolveAgent({ name: "review", discovery: found, projectTrust: "explicit", approve });

    expect(agent).toMatchObject({ name: "review", source: "project", filePath: paths["project:review.md"] });
    expect(approve).not.toHaveBeenCalled();
  });

  it("lets a project agent override a global agent of the same name when the project is explicitly trusted", async () => {
    const { discovery: found } = await discovery({
      global: { "scout.md": globalScout },
      project: { "scout.md": projectScout },
    });

    const agent = await resolveAgent({ name: "scout", discovery: found, projectTrust: "explicit" });

    expect(agent.source).toBe("project");
    expect(agent.instructions.trim()).toBe("Project instructions.");
  });

  it.each(projectAgentCases)("runs %s after the user approves it", async (_label, files, name) => {
    const { discovery: found, paths } = await discovery(files);
    const approve = vi.fn(async () => true);

    const agent = await resolveAgent({ name, discovery: found, projectTrust: "unconfirmed", approve });

    expect(agent.source).toBe("project");
    expect(approve).toHaveBeenCalledTimes(1);
    expect(approve).toHaveBeenCalledWith(
      expect.objectContaining({ name, source: "project", filePath: paths[`project:${name}.md`] }),
    );
  });

  it.each(projectAgentCases)(
    "refuses %s when the user declines, without falling back to a global agent",
    async (_label, files, name) => {
      const { discovery: found } = await discovery(files);
      const approve = vi.fn(async () => false);

      await expect(resolveAgent({ name, discovery: found, projectTrust: "unconfirmed", approve })).rejects.toThrow(
        approvalRequired(name),
      );
      expect(approve).toHaveBeenCalledTimes(1);
    },
  );

  it.each(projectAgentCases)(
    "rejects %s without approval when no approval prompt is available",
    async (_label, files, name) => {
      const { discovery: found } = await discovery(files);

      await expect(resolveAgent({ name, discovery: found, projectTrust: "unconfirmed" })).rejects.toThrow(
        approvalRequired(name),
      );
    },
  );

  it("reports an invalid project extension declaration instead of selecting the same-name global agent", async () => {
    const { discovery: found, paths } = await discovery({
      global: { "scout.md": globalScout },
      project: {
        "review-config.md": agentMarkdown(["name: scout", "description: project scout", "extensions: guard.ts"]),
      },
    });

    const resolution = resolveAgent({ name: "scout", discovery: found, projectTrust: "explicit" });

    await expect(resolution).rejects.toThrow(paths["project:review-config.md"]);
    await expect(resolution).rejects.toThrow(/extensions.*(?:list|array)/is);
  });

  it("rejects an unknown agent name and lists the available agents", async () => {
    const { discovery: found } = await discovery({
      global: { "scout.md": globalScout },
      project: { "review.md": projectReview },
    });

    const error = await resolveAgent({ name: "missing", discovery: found, projectTrust: "explicit" }).then(
      () => undefined,
      (e: unknown) => e,
    );

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("missing");
    expect((error as Error).message).toContain("scout");
    expect((error as Error).message).toContain("review");
  });
});
