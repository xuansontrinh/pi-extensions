import { expect, it } from "vitest";
import { discoverAgents } from "../../src/agents.js";
import { loadConfig } from "../../src/config.js";
import { writeSettings } from "../support/settings.js";
import { writeFileIn } from "../support/temp-dir.js";
import { runScenario } from "./harness.js";
import { measure } from "./measure.js";
import { buildReport } from "./report.js";

it("measures discovery and configuration loading with one synthetic agent", async () => {
  const outcome = await runScenario("agent-discovery", async ({ cwd, agentDir }) => {
    await writeFileIn(cwd, ".pi/agents/synthetic.md", "---\nname: synthetic\ndescription: Benchmark agent\n---\n");
    await writeSettings(agentDir, { maxConcurrency: 2 });

    const metrics = { discovery: [] as number[], configuration: [] as number[] };
    for (let sample = 0; sample < 5; sample++) {
      let discovery: Awaited<ReturnType<typeof discoverAgents>> | undefined;
      metrics.discovery.push(
        await measure(async () => {
          discovery = await discoverAgents({ cwd, agentDir });
        }),
      );
      expect(discovery).toMatchObject({ agents: [{ name: "synthetic" }], diagnostics: [] });

      let config: Awaited<ReturnType<typeof loadConfig>> | undefined;
      metrics.configuration.push(
        await measure(async () => {
          config = await loadConfig({ agentDir });
        }),
      );
      expect(config?.maxConcurrency).toBe(2);
      expect(config?.history.problem).toBeUndefined();
    }
    return { status: "success", metrics };
  });

  process.stdout.write(`${JSON.stringify(buildReport([outcome]), null, 2)}\n`);
  expect(outcome.status).toBe("success");
}, 90_000);
