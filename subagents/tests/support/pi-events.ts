export const sessionHeader = {
  type: "session",
  version: 3,
  id: "s1",
  timestamp: "2026-01-01T00:00:00.000Z",
  cwd: "/work",
};

export function assistantEnd(text: string, overrides: Record<string, unknown> = {}) {
  return {
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text }],
      model: "stand-in-model",
      stopReason: "stop",
      usage: {
        input: 10,
        output: 5,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 15,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 },
      },
      ...overrides,
    },
  };
}

export const toolResult = (overrides: Record<string, unknown> = {}) => ({
  role: "toolResult",
  toolCallId: "call_1",
  toolName: "bash",
  content: [{ type: "text", text: "ok" }],
  isError: false,
  timestamp: 1,
  ...overrides,
});

export const turnEnd = (message: unknown, ...toolResults: unknown[]) => ({ type: "turn_end", message, toolResults });

export const agentEnd = (willRetry = false, messages: unknown[] = []) => ({ type: "agent_end", messages, willRetry });

export const settled = (aborted = false) => ({ type: "agent_settled", aborted });

export const jsonl = (...events: unknown[]) => events.map((event) => `${JSON.stringify(event)}\n`).join("");
