import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { onTestFinished, vi } from "vitest";
import { runOptions } from "./run-agent.js";
import { makeTempDir, writeFileIn } from "./temp-dir.js";

interface ModelRequest {
  messages: { role: string; content: string | { type: string; text?: string }[] }[];
}

const cli = fileURLToPath(new URL("bundle/cli.js", import.meta.resolve("@earendil-works/pi-coding-agent")));
export const localReply = "Reply from the loopback model.";

export async function localPi() {
  const dir = await makeTempDir();
  const agentDir = await makeTempDir();
  const requests: ModelRequest[] = [];
  const server = createServer(async (request, response) => {
    request.setEncoding("utf8");
    let body = "";
    for await (const chunk of request) body += chunk;
    requests.push(JSON.parse(body) as ModelRequest);
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    for (const choices of [
      [{ index: 0, delta: { role: "assistant", content: localReply }, finish_reason: null }],
      [{ index: 0, delta: {}, finish_reason: "stop" }],
    ]) {
      response.write(`data: ${JSON.stringify({ id: "local-completion", choices })}\n\n`);
    }
    response.end("data: [DONE]\n\n");
  });
  onTestFinished(() => {
    server.close();
    server.closeAllConnections();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
  await writeFileIn(
    agentDir,
    "models.json",
    JSON.stringify({
      providers: {
        loopback: {
          baseUrl: `http://127.0.0.1:${address.port}/v1`,
          api: "openai-completions",
          apiKey: "test-key",
          models: [{ id: "local-model" }],
        },
      },
    }),
  );
  await writeFileIn(agentDir, "settings.json", JSON.stringify({ defaultProjectTrust: "always" }));
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  vi.stubEnv("PI_OFFLINE", "1");
  vi.stubEnv("NO_PROXY", "127.0.0.1");
  vi.stubEnv("no_proxy", "127.0.0.1");
  const options = runOptions(
    { dir, pi: { command: process.execPath, args: [cli] } },
    { resolved: { model: "loopback/local-model", thinkingLevel: undefined, tools: [] }, projectTrusted: true },
  );
  return { dir, agentDir, options, requests };
}

export function messageText(request: ModelRequest, role: string): string[] {
  return request.messages
    .filter((message) => message.role === role)
    .map(({ content }) => (typeof content === "string" ? content : content.map(({ text }) => text ?? "").join("")));
}
