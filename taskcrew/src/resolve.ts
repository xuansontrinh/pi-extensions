import {
  BUILTIN_TOOLS,
  type AgentDefinition,
  type BuiltinTool,
  type ParentSettings,
  type SubagentTask,
  type ThinkingLevel,
} from "./types.js";

export interface ResolvedTask {
  model: string | undefined;
  thinkingLevel: ThinkingLevel | undefined;
  tools: BuiltinTool[];
}

function resolveTools(agent: AgentDefinition): BuiltinTool[] {
  const tools = agent.tools ?? [];
  const unsupported = tools.find((tool) => !BUILTIN_TOOLS.includes(tool as BuiltinTool));
  if (unsupported !== undefined) {
    throw new Error(
      `Agent "${agent.name}" lists unsupported tool "${unsupported}". Name built-in tools explicitly: ${BUILTIN_TOOLS.join(", ")}.`,
    );
  }
  return tools as BuiltinTool[];
}

export function resolveTask({
  task,
  agent,
  parent,
}: {
  task: SubagentTask;
  agent: AgentDefinition;
  parent: ParentSettings;
}): ResolvedTask {
  return {
    model: task.model ?? agent.model ?? parent.model,
    thinkingLevel: task.thinkingLevel ?? agent.thinkingLevel ?? parent.thinkingLevel,
    tools: resolveTools(agent),
  };
}
