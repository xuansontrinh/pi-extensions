import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { writeAgent } from "../support/delegation.js";
import { localPi, writeSystemPromptExtension } from "../support/local-pi.js";
import { writeSettings } from "../support/settings.js";
import type { ScenarioContext } from "./harness.js";

export const TASK = { agent: "synthetic", task: "Return the scripted reply." };
export const INSTRUCTIONS = "Synthetic custom instructions.";
export const EXTENSION_MARKER = "Synthetic local extension loaded.";
export const WORKLOAD_TIMEOUT_MS = 15_000;

export function matchesStartupPromptMarkers(
  systemPrompt: string,
  { customInstructions, localExtension }: { customInstructions: boolean; localExtension: boolean },
): boolean {
  return (
    systemPrompt.includes(INSTRUCTIONS) === customInstructions &&
    systemPrompt.includes(EXTENSION_MARKER) === localExtension
  );
}

export async function setupLocalPi(context: ScenarioContext, onRequest?: () => void) {
  const { agentDir, cwd } = context;
  const homeDir = join(agentDir, "home");
  await mkdir(homeDir);
  // Pi stops its project skill search at .git, even when the OS temp directory is under the original home.
  await mkdir(join(cwd, ".git"));
  return localPi(undefined, { ...context, homeDir, ...(onRequest && { onRequest }) });
}

export async function setupLocalWorkload(
  context: ScenarioContext,
  {
    customInstructions = false,
    localExtension = false,
    mode = "foreground",
    concurrency = 2,
  }: {
    customInstructions?: boolean;
    localExtension?: boolean;
    mode?: "foreground" | "background";
    concurrency?: number;
  },
  onRequest?: () => void,
) {
  const { agentDir, cwd } = context;
  const local = await setupLocalPi(context, onRequest);
  const originalScript = process.argv[1];
  // TaskCrew's ordinary re-entry path should launch the CLI paired with the SDK, not the Vitest worker.
  process.argv[1] = local.options.pi!.args[0]!;
  context.onCleanup(() => {
    if (originalScript === undefined) process.argv.splice(1, 1);
    else process.argv[1] = originalScript;
  });
  const extension = localExtension && (await writeSystemPromptExtension(cwd, "local.mjs", EXTENSION_MARKER));
  await writeAgent(
    join(agentDir, "agents"),
    TASK.agent,
    [
      `model: ${local.options.resolved.model}`,
      "tools: []",
      ...(extension ? [`extensions: ${JSON.stringify([extension])}`] : []),
    ],
    customInstructions ? INSTRUCTIONS : "",
  );
  await writeSettings(agentDir, { subagentExecution: mode, maxConcurrency: concurrency, history: { enabled: false } });
  return local.requests;
}
