export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export const BUILTIN_TOOLS = ["read", "bash", "edit", "write", "grep", "find", "ls", "powershell"] as const;
export type BuiltinTool = (typeof BUILTIN_TOOLS)[number];

export interface SubagentConfig {
  maxConcurrency: number;
  maxBatchSize: number;
}

export interface AgentDefinition {
  name: string;
  description: string;
  instructions: string;
  source: "global" | "project";
  filePath: string;
  model?: string;
  thinkingLevel?: ThinkingLevel;
  tools?: string[];
  extensions?: string[];
}

export interface SubagentTask {
  agent: string;
  /** For display only: the agent does not get it. */
  title?: string;
  task: string;
  model?: string;
  thinkingLevel?: ThinkingLevel;
}

export interface Usage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  turns: number;
}

export interface ToolActivity {
  name: string;
  state: "running" | "done" | "failed";
}

/** What a running child has shown so far, for display only. */
export interface Progress {
  usage: Usage;
  output: string;
  tools: ToolActivity[];
  reportedThinkingLevel?: ThinkingLevel;
}

export interface ParentSettings {
  model?: string;
  thinkingLevel?: ThinkingLevel;
}
