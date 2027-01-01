import { createServer, type RequestListener } from "node:http";
import { fileURLToPath } from "node:url";
import { onTestFinished } from "vitest";
import { runOptions } from "./run-agent.js";
import { makeTempDir, writeFileIn } from "./temp-dir.js";

export interface ModelRequest {
  messages: { role: string; content: string | { type: string; text?: string }[] }[];
}

interface ModelToolCall {
  name: string;
  arguments: Record<string, unknown>;
}

type ModelReply = string | ModelToolCall;

const cli = fileURLToPath(new URL("bundle/cli.js", import.meta.resolve("@earendil-works/pi-coding-agent")));
export const localReply = "Reply from the loopback model.";

type RegisterCleanup = (cleanup: () => void | Promise<void>) => void;
const testCleanup: RegisterCleanup = (cleanup) => onTestFinished(() => cleanup());

export async function serveLoopback(listener: RequestListener, onCleanup = testCleanup): Promise<string> {
  const server = createServer(listener);
  onCleanup(() => {
    if (!server.listening) return;
    return new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
      server.closeAllConnections();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
  return `http://127.0.0.1:${address.port}`;
}

interface LocalPiScope {
  cwd: string;
  agentDir: string;
  homeDir?: string;
  onCleanup: RegisterCleanup;
  onRequest?: () => void;
}

/** The model answers every request with `script`, or makes the call in it first and then always gives the same reply. */
export async function localPi(
  script?: ModelToolCall | ((request: ModelRequest) => Promise<ModelReply>),
  scope?: LocalPiScope,
) {
  const {
    cwd: dir,
    agentDir,
    homeDir,
    onCleanup,
    onRequest,
  }: LocalPiScope = scope ?? {
    cwd: await makeTempDir(),
    agentDir: await makeTempDir(),
    onCleanup: testCleanup,
  };
  const requests: ModelRequest[] = [];
  const url = await serveLoopback(async (request, response) => {
    onRequest?.();
    request.setEncoding("utf8");
    let body = "";
    for await (const chunk of request) body += chunk;
    const modelRequest = JSON.parse(body) as ModelRequest;
    requests.push(modelRequest);
    const isFirst = requests.length === 1;
    const reply = typeof script === "function" ? await script(modelRequest) : (isFirst && script) || localReply;
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    const delta =
      typeof reply === "string"
        ? { role: "assistant", content: reply }
        : {
            role: "assistant",
            tool_calls: [
              {
                index: 0,
                id: "call-local-tool",
                type: "function",
                function: { name: reply.name, arguments: JSON.stringify(reply.arguments) },
              },
            ],
          };
    for (const choices of [
      [{ index: 0, delta, finish_reason: null }],
      [{ index: 0, delta: {}, finish_reason: typeof reply === "string" ? "stop" : "tool_calls" }],
    ]) {
      response.write(`data: ${JSON.stringify({ id: "local-completion", choices })}\n\n`);
    }
    response.end("data: [DONE]\n\n");
  }, onCleanup);
  await writeFileIn(
    agentDir,
    "models.json",
    JSON.stringify({
      providers: {
        loopback: {
          baseUrl: `${url}/v1`,
          api: "openai-completions",
          apiKey: "test-key",
          models: [{ id: "local-model" }],
        },
      },
    }),
  );
  await writeFileIn(agentDir, "settings.json", JSON.stringify({ defaultProjectTrust: "always" }));
  const bypassLoopback = (existing?: string) => [existing, "127.0.0.1"].filter(Boolean).join(",");
  const env = {
    ...(homeDir === undefined ? {} : { HOME: homeDir, USERPROFILE: homeDir }),
    PI_CODING_AGENT_DIR: agentDir,
    PI_OFFLINE: "1",
    NO_PROXY: bypassLoopback(process.env.NO_PROXY ?? process.env.no_proxy),
    no_proxy: bypassLoopback(process.env.no_proxy ?? process.env.NO_PROXY),
  };
  for (const [key, value] of Object.entries(env)) {
    if (process.platform === "win32" && key === "no_proxy") continue;
    const previous = process.env[key];
    onCleanup(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
    process.env[key] = value;
  }
  const options = runOptions(
    { dir, pi: { command: process.execPath, args: [cli] } },
    { resolved: { model: "loopback/local-model", thinkingLevel: undefined, tools: [] }, projectTrusted: true },
  );
  return { dir, agentDir, options, requests };
}

export function writeSystemPromptExtension(dir: string, file: string, marker: string): Promise<string> {
  return writeFileIn(
    dir,
    file,
    `export default (pi) => pi.on("before_agent_start", (event) => ({
      systemPrompt: event.systemPrompt + ${JSON.stringify(`\n${marker}`)},
    }));`,
  );
}

export function messageText(request: ModelRequest, role: string): string[] {
  return request.messages
    .filter((message) => message.role === role)
    .map(({ content }) => (typeof content === "string" ? content : content.map(({ text }) => text ?? "").join("")));
}
