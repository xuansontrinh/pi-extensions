import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { discoverAgents } from "../../src/agents.js";
import { loadConfig, settingsFile } from "../../src/config.js";
import { verifySettings } from "../../src/history.js";
import { writeProjectAgent } from "../support/delegation.js";
import { writeSettings } from "../support/settings.js";
import type { ScenarioContext } from "./harness.js";
import { assertSampleCount, measure } from "./measure.js";
import type { ScenarioResult } from "./report.js";

interface Settings {
  samples: number;
  agentCount: 1 | 10 | 50;
}

type Operation = (context: ScenarioContext, settings: Settings) => unknown;
interface Dependencies {
  now?: () => number;
  discovery?: Operation;
  configuration?: Operation;
  trustLookup?: Operation;
  permissionVerification?: Operation;
}

export async function measurePreparation(
  context: ScenarioContext,
  settings: Settings,
  dependencies: Dependencies = {},
): Promise<ScenarioResult> {
  const { agentDir, cwd } = context;
  const { now } = dependencies;
  const metrics = {
    discovery: [] as number[],
    configuration: [] as number[],
    trustLookup: [] as number[],
    permissionVerification: [] as number[],
    repeatedDiscovery: [] as number[],
  };
  try {
    assertSampleCount(settings.samples);
    if (!dependencies.discovery) {
      for (let index = 0; index < settings.agentCount; index++) {
        await writeProjectAgent(context, `synthetic-${index + 1}`);
      }
    }
    if (!dependencies.configuration || !dependencies.permissionVerification) {
      await writeSettings(agentDir, { maxConcurrency: 2 });
    }
    if (!dependencies.trustLookup) new ProjectTrustStore(agentDir).set(cwd, true);

    const discovery: Operation =
      dependencies.discovery ??
      (async () => {
        const { agents, diagnostics } = await discoverAgents(context);
        if (agents.length !== settings.agentCount || diagnostics.length) throw new Error("Synthetic discovery failed");
      });
    const operations: Record<keyof typeof metrics, Operation> = {
      discovery,
      configuration:
        dependencies.configuration ??
        (async () => {
          const config = await loadConfig(context);
          if (config.maxConcurrency !== 2 || config.history.problem) throw new Error("Synthetic configuration failed");
        }),
      trustLookup:
        dependencies.trustLookup ??
        (() => {
          if (new ProjectTrustStore(agentDir).get(cwd) !== true) throw new Error("Synthetic trust lookup failed");
        }),
      permissionVerification: dependencies.permissionVerification ?? (() => verifySettings(settingsFile(agentDir))),
      repeatedDiscovery: discovery,
    };
    for (let sample = 0; sample < settings.samples; sample++) {
      for (const [name, operation] of Object.entries(operations) as [keyof typeof metrics, Operation][]) {
        metrics[name].push(await measure(() => operation(context, settings), now));
      }
    }
    return { status: "success", metrics };
  } catch {
    return { status: "failed", reason: "execution-error" };
  }
}
