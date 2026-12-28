import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { DefaultPackageManager } from "@earendil-works/pi-coding-agent";
import { expect, it, onTestFinished, vi } from "vitest";
import { runAgent } from "../src/runner.js";
import {
  answerRuns,
  callTool,
  completed,
  delegationHome,
  globalAgentsDir,
  saveProjectTrust,
  sessionTool,
  textOf,
  toolContext,
  writeAgent,
} from "./support/delegation.js";
import { localPi, localReply, messageText, writeSystemPromptExtension } from "./support/local-pi.js";
import { suiteTimeout } from "./support/ownership.js";
import { writeFileIn } from "./support/temp-dir.js";

vi.mock("../src/runner.js");

async function localSession() {
  const { dir, agentDir, options, requests } = await localPi();
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const home = { cwd: await realpath(dir), agentDir };
  const actual = await vi.importActual<typeof import("../src/runner.js")>("../src/runner.js");
  vi.mocked(runAgent)
    .mockReset()
    .mockImplementation((run) => actual.runAgent({ ...run, pi: options.pi! }));
  return { home, tool: sessionTool(home), requests, settings: [`model: ${options.resolved.model}`] };
}

it("discloses extension sources and risks and resolves nothing for a batch without approval", async ({
  onTestFinished,
}) => {
  const home = await delegationHome();
  vi.stubEnv("PI_OFFLINE", "1");
  const packageCalls = (["resolveExtensionSources", "resolve", "install", "installAndPersist"] as const).map((method) =>
    vi.spyOn(DefaultPackageManager.prototype, method),
  );
  onTestFinished(() => {
    for (const call of packageCalls) call.mockRestore();
  });
  const globalDir = globalAgentsDir(home);
  await writeFileIn(globalDir, "global-guard.mjs", "export default () => {};");
  await writeAgent(globalDir, "global", ['extensions: ["./global-guard.mjs"]']);
  const projectDir = join(home.cwd, ".pi", "agents");
  const localSource = await writeFileIn(projectDir, "guards/local.mjs", "export default () => {};");
  const npm = "npm:@example/project-guard@1.2.3";
  const git = "git:github.com/example/project-guard@v1";
  await writeAgent(projectDir, "project", [`extensions: ${JSON.stringify(["./guards/local.mjs", npm, git])}`]);
  const tool = sessionTool(home);
  const confirm = vi.fn(async (_title: string, _message: string) => false);
  const request = {
    tasks: [
      { agent: "global", task: "First" },
      { agent: "project", task: "Second" },
    ],
  };
  answerRuns(() => completed("should not start"));

  await expect(callTool(tool, request, toolContext(home.cwd, { hasUI: true, ui: { confirm } }))).rejects.toThrow(
    /project|approv|declin/i,
  );
  await expect(callTool(tool, request, toolContext(home.cwd))).rejects.toThrow(/project|approv|trust/i);

  expect(confirm).toHaveBeenCalledTimes(1);
  const disclosure = confirm.mock.calls[0]?.slice(0, 2).join("\n") ?? "";
  for (const source of [localSource, npm, git]) expect.soft(disclosure).toContain(source);
  expect.soft(disclosure).toMatch(/download/i);
  expect.soft(disclosure).toMatch(/install/i);
  expect.soft(disclosure).toMatch(/(?:execut\w*|run\w*).*code|code.*(?:execut\w*|run\w*)/is);
  for (const call of packageCalls) expect.soft(call).not.toHaveBeenCalled();
  expect(runAgent).not.toHaveBeenCalled();
});

it(
  "loads the project agent's extension after one-time approval without trusting later calls",
  suiteTimeout,
  async () => {
    const { home, tool, requests, settings } = await localSession();
    const dir = join(home.cwd, ".pi", "agents");
    const marker = "Approved guard is active.";
    await writeSystemPromptExtension(dir, "guard.ts", marker);
    await writeAgent(dir, "project", [...settings, 'extensions: ["./guard.ts"]']);
    const confirm = vi.fn(async () => true);
    const request = { agent: "project", task: "Look" };

    const result = await callTool(tool, request, toolContext(home.cwd, { hasUI: true, ui: { confirm } }));
    await expect(callTool(tool, request, toolContext(home.cwd))).rejects.toThrow(/project|approv|trust/i);

    expect(confirm).toHaveBeenCalledTimes(1);
    expect(textOf(result)).toBe(localReply);
    expect(requests).toHaveLength(1);
    expect(messageText(requests[0]!, "system").join("\n")).toContain(marker);
  },
);

it(
  "keeps successful batch siblings when a trusted project's required extension fails without trying a global fallback",
  suiteTimeout,
  async () => {
    const { home, tool, requests, settings } = await localSession();
    const { cwd } = home;
    const projectDir = join(cwd, ".pi", "agents");
    const globalDir = globalAgentsDir(home);
    const missing = "missing-project-guard.mjs";
    await saveProjectTrust(home, JSON.stringify({ [cwd]: true }));
    await writeAgent(projectDir, "reviewer", [...settings, `extensions: ["./${missing}"]`]);
    await writeAgent(globalDir, "reviewer", settings);
    await writeFileIn(globalDir, "needed.mjs", "export default () => {};");
    await writeAgent(globalDir, "scout", [...settings, 'extensions: ["./needed.mjs"]']);

    const result = await callTool(
      tool,
      {
        tasks: [
          { agent: "reviewer", task: "Must not reach the model" },
          { agent: "scout", task: "Run the sibling" },
        ],
      },
      toolContext(cwd),
    );

    expect.soft(JSON.parse(textOf(result))).toEqual([
      { agent: "reviewer", status: "failed", error: expect.stringContaining(missing) },
      { agent: "scout", status: "completed", output: localReply },
    ]);
    expect(requests.flatMap((request) => messageText(request, "user"))).toEqual(["Task: Run the sibling"]);
  },
);
