import { createExecutionState } from "../../src/execution-state.js";

export type Tool = [id: string, name: string];

export const distinctTools = (count: number) =>
  Array.from({ length: count }, (_, index): Tool => [`call-${index}`, `tool-${index}`]);

export function started(tools: Tool[]) {
  const state = createExecutionState();
  state.apply(tools.map(([id, name]) => ({ type: "tool_start", id, name, args: {} })));
  return {
    ...state,
    finish: (finished: Tool[], isError = false) =>
      state.apply(finished.map(([id, name]) => ({ type: "tool_end", id, name, isError }))),
    running: () => state.tools().flatMap(({ name, state }) => (state === "running" ? [name] : [])),
  };
}
