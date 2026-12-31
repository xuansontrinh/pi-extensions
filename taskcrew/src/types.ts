export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export const BUILTIN_TOOLS = ["read", "bash", "edit", "write", "grep", "find", "ls", "powershell"] as const;
export type BuiltinTool = (typeof BUILTIN_TOOLS)[number];

/** Compact only counts the tasks that were completed or cancelled. */
export const BOARD_MODES = ["compact", "full"] as const;
/** The most tasks to list, however much room there is. */
export const BOARD_LIMITS = ["auto", 3, 5, 8, 10] as const;
/** Which tasks come first: the active and failed ones, or the newest. */
export const BOARD_ORDERS = ["active", "newest"] as const;

export interface BoardSettings {
  mode: (typeof BOARD_MODES)[number];
  maxTasks: (typeof BOARD_LIMITS)[number];
  order: (typeof BOARD_ORDERS)[number];
}

export const isLive = ({ status }: { status: string }) => status === "queued" || status === "running";

export const COMMAND_TOOL = "taskcrew_command";

export interface CommandSettings {
  enabled: boolean;
  autoBackgroundSeconds: "off" | number;
}

export const BACKGROUND_SHORTCUTS = ["alt+down", "ctrl+alt+b", "off"] as const;
export type BackgroundShortcut = (typeof BACKGROUND_SHORTCUTS)[number];

export const SUBAGENT_EXECUTIONS = ["background", "foreground"] as const;

export interface SubagentConfig {
  commands: CommandSettings;
  backgroundShortcut: BackgroundShortcut;
  maxConcurrency: number;
  maxBatchSize: number;
  subagentExecution: (typeof SUBAGENT_EXECUTIONS)[number];
  history: {
    /** Whether the children of a persistent parent save their sessions. */
    enabled: boolean;
    /** How long a saved session is kept after its task ended. */
    retentionDays: number;
    /** Why these settings cannot be trusted, so that no history is saved or removed. */
    problem?: string;
  };
  board: BoardSettings;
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

export const emptyUsage: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 };

export interface ToolActivity {
  name: string;
  /** `unfinished` is a call in a saved history that has no result. */
  state: "running" | "done" | "failed" | "unfinished";
  /** What a recognized call does, such as "Read session.ts". */
  label?: string;
  /** Its place among all calls of the task, unless that is its place in the list. */
  number?: number;
  /**
   * Which call this is, in memory and in the saved session alike, whose orders can differ: its place among the calls of
   * the model, such as "3", or for a call by another tool, "3/1" for the first one that call 3 made. Left out if it is
   * the same as the number.
   */
  place?: string;
  /** Shown only on demand, like the result. */
  args?: string;
  result?: string;
  /** When the parent observed its start and end, not what the child reports. */
  startedAt?: number;
  endedAt?: number;
  /** How long a saved call took, as Pi measured it. */
  durationMs?: number;
}

export type LastTool = Pick<ToolActivity, "name" | "state" | "label">;

/** What a running child has shown so far, for display only. */
export interface Progress {
  usage: Usage;
  output: string;
  tools: ToolActivity[];
  /** The number of all calls, unless `tools` still has them all. */
  toolCount?: number;
  /** The call that was the last to end, which `tools` can have dropped. */
  lastTool?: LastTool;
  reportedThinkingLevel?: ThinkingLevel;
}

export interface ParentSettings {
  model?: string;
  thinkingLevel?: ThinkingLevel;
}
