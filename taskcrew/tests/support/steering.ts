import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { expect, onTestFinished, vi } from "vitest";
import type { SubagentConfig } from "../../src/types.js";
import { globalAgentsDir, writeAgent } from "./delegation.js";
import { scoutHome } from "./inspection.js";
import { localPi } from "./local-pi.js";
import { readPid } from "./processes.js";
import { patient } from "./readiness.js";
import { setScopedEnv } from "./scoped-env.js";
import { writeSettings } from "./settings.js";
import { shellSession } from "./shell-session.js";
import { startCrewBatch } from "./task-control.js";
import type { Track } from "./task-lifecycle.js";
import { writeFileIn } from "./temp-dir.js";

export const steerInput = (task: number, message: string) => ({ task, action: "steer", message });

export function expectSteeringReceipt(
  result: { isError: boolean; text: string; details: unknown },
  disposition: "queued" | "handled",
  message: string,
) {
  expect(result.isError, result.text).toBe(false);
  expect(result.text).toMatch(new RegExp(`\\b${disposition}\\b`, "i"));
  if (disposition === "handled") expect(result.text).toMatch(/extension/i);
  expect(result.text).not.toMatch(/\b(?:agent|subagent) (?:acted on|received|applied|followed)\b/i);
  expect(result.text).not.toMatch(/\b(?:was|has been) (?:delivered|applied)\b/i);
  expect(JSON.stringify(result)).not.toContain(message);
}

const realExtension = fileURLToPath(new URL("../fixtures/steering-tool.mjs", import.meta.url));

export const steeringModel = (dialog?: string) => localPi({ name: "read", arguments: dialog ? { dialog } : {} });

function childCommand(script: string) {
  const original = process.argv[1];
  onTestFinished(() => {
    process.argv[1] = original!;
  });
  process.argv[1] = script;
}

type SessionOptions = Parameters<typeof shellSession>[1];

export async function realSteeringSession(instructions: string, history = false) {
  const child = await steeringModel();
  const { dir: cwd, agentDir, options } = child;
  const home = { cwd, agentDir };
  await writeAgent(
    globalAgentsDir(home),
    "scout",
    [`model: ${options.resolved.model}`, "tools: read", `extensions: ${JSON.stringify([realExtension])}`],
    instructions,
  );
  if (history) await writeSettings(agentDir, { history: { enabled: true } });
  childCommand(options.pi!.args[0]!);
  const pi = await shellSession(home, {
    ...(history && { sessionManager: SessionManager.create(cwd, join(agentDir, "sessions")) }),
  });
  return {
    ...child,
    pi,
    started: (task: number) =>
      vi.waitFor(async () => {
        const view = pi.lifecycle.inspect(task);
        expect(view, JSON.stringify(view)).toMatchObject({
          status: "running",
          tools: [{ name: "read", state: "running" }],
        });
        const pid = Number(await readFile(join(cwd, "steering-tool-started"), "utf8"));
        expect(pid).toBeGreaterThan(0);
        return pid;
      }, patient),
    release: async () => {
      await writeFileIn(cwd, "steering-tool-release", "");
    },
  };
}

export async function scriptedSteeringSession(
  config?: Partial<SubagentConfig>,
  {
    holdStartup = false,
    persist = false,
    ...options
  }: NonNullable<SessionOptions> & {
    holdStartup?: boolean;
    persist?: boolean;
  } = {},
) {
  const home = await scoutHome(config);
  setScopedEnv("STEERING_FIXTURE_DIR", home.cwd, (restore) => onTestFinished(restore));
  childCommand(fileURLToPath(new URL("../fixtures/steering-rpc.mjs", import.meta.url)));
  if (holdStartup) await writeFileIn(home.cwd, "hold-startup", "");
  const pi = await shellSession(home, {
    ...options,
    ...(persist && { sessionManager: SessionManager.create(home.cwd, join(home.agentDir, "sessions")) }),
  });
  return {
    home,
    pi,
    async running(task: number, name: string) {
      const pid = await readPid(join(home.cwd, `${name}.pid`));
      await vi.waitFor(() => {
        expect(pi.lifecycle.inspect(task)).toMatchObject({ status: "running", tools: [{ name: "read" }] });
      }, patient);
      return pid;
    },
    messages: async (name: string) => {
      try {
        const log = await readFile(join(home.cwd, `${name}.steer`), "utf8");
        return log
          .trimEnd()
          .split("\n")
          .map((line) => JSON.parse(line) as string);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw error;
      }
    },
  };
}

export async function startSteeringPair(track: Track) {
  const { pi, running, messages } = await scriptedSteeringSession({ maxConcurrency: 2 });
  const [targetTask, siblingTask] = await startCrewBatch(pi, track, ["target", "sibling"]);
  const target = targetTask!.number;
  const sibling = siblingTask!.number;
  const pids = await Promise.all([running(target, "target"), running(sibling, "sibling")] as const);
  return { pi, messages, target, sibling, pids };
}

export { realExtension };
