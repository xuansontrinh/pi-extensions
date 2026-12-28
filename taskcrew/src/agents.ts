import { readdir, readFile, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { parse } from "yaml";
import { THINKING_LEVELS, type AgentDefinition, type ThinkingLevel } from "./types.js";

export interface Diagnostic {
  filePath: string;
  message: string;
  invalidProjectAgent?: string;
}

export interface Discovery {
  agents: AgentDefinition[];
  diagnostics: Diagnostic[];
}

/** "explicit" only when Pi records a trust decision for the project, not when it is implicitly trusted. */
export type ProjectTrust = "explicit" | "unconfirmed";

const FRONTMATTER = /^﻿?---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n([\s\S]*))?$/;

function parseTools(value: unknown): string[] {
  if (typeof value === "string") {
    return value
      .split(",")
      .map((tool) => tool.trim())
      .filter(Boolean);
  }
  if (Array.isArray(value) && value.every((tool) => typeof tool === "string")) return value;
  throw new Error("tools must be a list of names or a comma-separated string.");
}

class InvalidExtensionsError extends Error {
  constructor(readonly agentName: string) {
    super("extensions must be a YAML list of non-empty source strings, for example [./guard.ts].");
  }
}

function parseAgent(content: string, source: AgentDefinition["source"], filePath: string): AgentDefinition {
  const match = FRONTMATTER.exec(content);
  if (!match)
    throw new Error("Missing YAML frontmatter; start the file with a --- block that sets name and description.");

  let frontmatter: unknown;
  try {
    frontmatter = parse(match[1] ?? "");
  } catch (error) {
    throw new Error(`Invalid YAML frontmatter: ${(error as Error).message}`);
  }
  if (typeof frontmatter !== "object" || frontmatter === null || Array.isArray(frontmatter)) {
    throw new Error("Frontmatter must be a YAML mapping that sets name and description.");
  }

  const { name, description, model, thinkingLevel, tools, extensions } = frontmatter as Record<string, unknown>;
  if (typeof name !== "string" || !name) throw new Error("Frontmatter needs a non-empty name.");
  if (
    extensions !== undefined &&
    (!Array.isArray(extensions) || !extensions.every((source) => typeof source === "string" && source.trim()))
  ) {
    throw new InvalidExtensionsError(name);
  }
  if (typeof description !== "string" || !description) throw new Error("Frontmatter needs a non-empty description.");
  if (model !== undefined && (typeof model !== "string" || !model.trim())) {
    throw new Error("model must be a non-empty string.");
  }
  if (thinkingLevel !== undefined && !THINKING_LEVELS.includes(thinkingLevel as ThinkingLevel)) {
    throw new Error(
      `Unknown thinkingLevel ${JSON.stringify(thinkingLevel)}; use one of ${THINKING_LEVELS.join(", ")}.`,
    );
  }

  return {
    name,
    description,
    instructions: match[2] ?? "",
    source,
    filePath,
    ...(model !== undefined && { model }),
    ...(thinkingLevel !== undefined && { thinkingLevel: thinkingLevel as ThinkingLevel }),
    ...(tools !== undefined && { tools: parseTools(tools) }),
    ...(extensions !== undefined && { extensions }),
  };
}

async function readAgents(dir: string, source: AgentDefinition["source"]): Promise<Discovery> {
  const entries = await readdir(dir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return [];
    throw error;
  });

  const result: Discovery = { agents: [], diagnostics: [] };
  for (const entry of entries.filter((e) => e.name.endsWith(".md") && (e.isFile() || e.isSymbolicLink()))) {
    const filePath = join(dir, entry.name);
    try {
      // Reading a link to a device or pipe might never end, and projects are read before the user trusts them.
      if (!(await stat(filePath)).isFile()) throw new Error("Not a regular file; link to a Markdown file instead.");
      result.agents.push(parseAgent(await readFile(filePath, "utf8"), source, filePath));
    } catch (error) {
      result.diagnostics.push({
        filePath,
        message: (error as Error).message,
        ...(source === "project" &&
          error instanceof InvalidExtensionsError && { invalidProjectAgent: error.agentName }),
      });
    }
  }
  return result;
}

export async function discoverAgents({ agentDir, cwd }: { agentDir: string; cwd: string }): Promise<Discovery> {
  const [global, project] = await Promise.all([
    readAgents(join(agentDir, "agents"), "global"),
    readAgents(join(cwd, ".pi", "agents"), "project"),
  ]);
  return {
    agents: [...global.agents, ...project.agents],
    diagnostics: [...global.diagnostics, ...project.diagnostics],
  };
}

export class UnknownAgentError extends Error {}

/** Every task that names an unknown agent repeats the list, which must leave room for the replies of the others. */
const MAX_SKIPPED_CHARS = 2000;

function describeSkipped(name: string, diagnostics: Diagnostic[]): string {
  const isNamedAfter = ({ filePath }: Diagnostic) => Number(basename(filePath, ".md") === name);
  const list = diagnostics
    // The most likely cause comes first, because a long list is cut.
    .toSorted((a, b) => isNamedAfter(b) - isNamedAfter(a))
    // YAML errors go on with an excerpt of the file.
    .map(({ filePath, message }) => `${filePath}: ${message.replace(/:?\n.*/s, "")}`)
    .join("; ");
  if (!list) return "";
  return ` Skipped files: ${list.length > MAX_SKIPPED_CHARS ? `${list.slice(0, MAX_SKIPPED_CHARS)}…` : list}`;
}

export async function resolveAgent({
  name,
  discovery,
  projectTrust,
  approve,
}: {
  name: string;
  discovery: Discovery;
  projectTrust: ProjectTrust;
  approve?: (agent: AgentDefinition) => Promise<boolean>;
}): Promise<AgentDefinition> {
  const named = discovery.agents.filter((agent) => agent.name === name);
  const agent = named.find((a) => a.source === "project") ?? named[0];
  if (agent?.source !== "project") {
    const invalid = discovery.diagnostics.find(({ invalidProjectAgent }) => invalidProjectAgent === name);
    if (invalid)
      throw new UnknownAgentError(`Invalid project agent "${name}" (${invalid.filePath}): ${invalid.message}`);
  }
  if (!agent) {
    const available = discovery.agents.map((a) => `${a.name} (${a.source})`).join(", ") || "none";
    const skipped = describeSkipped(name, discovery.diagnostics);
    throw new UnknownAgentError(`Unknown agent "${name}". Available agents: ${available}.${skipped}`);
  }

  if (agent.source === "project" && projectTrust !== "explicit" && !(await approve?.(agent))) {
    throw new Error(
      `Project agent "${name}" (${agent.filePath}) requires user approval before it can run, and none was given.`,
    );
  }
  return agent;
}
