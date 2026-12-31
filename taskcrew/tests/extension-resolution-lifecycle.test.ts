import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { DefaultPackageManager } from "@earendil-works/pi-coding-agent";
import { expect, it, onTestFinished, vi } from "vitest";
import { DEFAULT_CONFIG } from "../src/config.js";
import { resolveAgentExtensions } from "../src/extensions.js";
import { BUDGET_MS } from "../src/process-ownership.js";
import { runAgent } from "../src/runner.js";
import { createScheduler } from "../src/scheduler.js";
import { createSubagentTool, type ToolContext } from "../src/tool.js";
import { inspectTasks } from "./support/activity.js";
import { delegationHome, globalAgentsDir, toolContext, writeAgent, type Home } from "./support/delegation.js";
import { suiteTimeout } from "./support/ownership.js";
import { agent, runOptions, startUntilReady } from "./support/run-agent.js";
import { standInPi } from "./support/stand-in-pi.js";
import { writeFileIn } from "./support/temp-dir.js";

const declared = (home: Home, extensions: string[]) => ({
  ...agent,
  filePath: join(globalAgentsDir(home), `${agent.name}.md`),
  extensions,
});

it("forwards a plain directory's index as a file, and rejects an empty directory", async () => {
  const home = await delegationHome();
  const root = globalAgentsDir(home);
  const index = await writeFileIn(root, "guard/index.ts", "export default () => {};");
  await mkdir(join(root, "empty"));

  await expect(resolveAgentExtensions({ ...home, agent: declared(home, ["./guard"]) })).resolves.toEqual([index]);
  await expect(resolveAgentExtensions({ ...home, agent: declared(home, ["./empty"]) })).rejects.toThrow(
    /\.\/empty.*no enabled extension/,
  );
});

it("does not silently drop a required built-in extension that the child disables", async () => {
  const home = await delegationHome();
  const source = "builtin:mcp";

  await expect(resolveAgentExtensions({ ...home, agent: declared(home, [source]) })).rejects.toThrow(source);
});

it("does not launch when distinct npm specifications resolve to the same package root", suiteTimeout, async () => {
  const home = await delegationHome();
  vi.stubEnv("PI_OFFLINE", "1");
  const child = await standInPi([]);
  const packageRoot = join(home.agentDir, "cached-guard");
  const path = await writeFileIn(packageRoot, "extensions/guard.mjs", "export default () => {};");
  const first = "npm:guard@1.0.0";
  const second = "npm:guard@2.0.0";
  const resolveSource = vi
    .spyOn(DefaultPackageManager.prototype, "resolveExtensionSources")
    .mockImplementation(async ([source]) => ({
      extensions: [
        { path, enabled: true, metadata: { source: source!, scope: "temporary", origin: "package", packageRoot } },
      ],
      skills: [],
      prompts: [],
      themes: [],
    }));
  onTestFinished(() => resolveSource.mockRestore());

  const result = await runAgent(runOptions(child, { agent: declared(home, [first, second]), agentDir: home.agentDir }));

  expect(result).toMatchObject({
    status: "failed",
    error: expect.stringContaining(
      `requires extension source "${second}": Shares Pi's npm install path with "${first}"`,
    ),
  });
  expect(resolveSource.mock.calls.map(([sources]) => sources)).toEqual([[first], [second]]);
  expect(existsSync(child.invocationFile)).toBe(false);
});

it("cancels without resolving the next source or spawning a child while a native resolution settles", async () => {
  const home = await delegationHome();
  const child = await standInPi([]);
  const guarded = declared(home, ["npm:one", "npm:two"]);
  const controller = new AbortController();
  const resolveSource = vi.spyOn(DefaultPackageManager.prototype, "resolveExtensionSources").mockImplementation(
    () =>
      new Promise((resolve) => {
        controller.signal.addEventListener(
          "abort",
          () => resolve({ extensions: [], skills: [], prompts: [], themes: [] }),
          { once: true },
        );
      }),
  );
  onTestFinished(() => {
    controller.abort();
    resolveSource.mockRestore();
  });
  const running = runAgent(runOptions(child, { agent: guarded, agentDir: home.agentDir, signal: controller.signal }));
  await vi.waitFor(() => expect(resolveSource).toHaveBeenCalledTimes(1));

  controller.abort();

  await expect(running).resolves.toMatchObject({ status: "cancelled" });
  expect(resolveSource.mock.calls.map(([sources]) => sources)).toEqual([["npm:one"]]);
  expect(existsSync(child.invocationFile)).toBe(false);
});

it("reports unconfirmed resolution cleanup at the deadline and retains the cache lock across reload", async () => {
  const home = await delegationHome();
  const first = await standInPi([]);
  const remote = declared(home, ["npm:one", "npm:two"]);
  const next = await standInPi([]);
  const waiting = declared(home, ["npm:next"]);
  const controller = new AbortController();
  let stopInstaller: (() => void) | undefined;
  const resolveSource = vi
    .spyOn(DefaultPackageManager.prototype, "resolveExtensionSources")
    .mockImplementationOnce(
      () => new Promise((_resolve, reject) => (stopInstaller = () => reject(new Error("Installer stopped")))),
    )
    .mockResolvedValue({ extensions: [], skills: [], prompts: [], themes: [] });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  onTestFinished(() => {
    controller.abort();
    stopInstaller?.();
    resolveSource.mockRestore();
    vi.useRealTimers();
  });
  const returned = vi.fn();
  const running = runAgent(runOptions(first, { agent: remote, agentDir: home.agentDir, signal: controller.signal }));
  void running.then(returned);
  expect(resolveSource).toHaveBeenCalledTimes(1);

  controller.abort();
  await vi.advanceTimersByTimeAsync(BUDGET_MS - 1);
  expect(returned).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(returned).toHaveBeenCalledWith({
    status: "failed",
    error: expect.stringMatching(/extension.*may still be running/i),
    usage: expect.objectContaining({ turns: 0 }),
  });

  vi.resetModules();
  const reloaded = await import("../src/runner.js");
  const queued = reloaded.runAgent(runOptions(next, { agent: waiting, agentDir: home.agentDir }));
  expect(resolveSource).toHaveBeenCalledTimes(1);
  stopInstaller!();
  await expect(queued).resolves.toMatchObject({ status: "failed", error: expect.stringContaining("npm:next") });
  expect(resolveSource.mock.calls.map(([sources]) => sources)).toEqual([["npm:one"], ["npm:next"]]);
  expect(existsSync(first.invocationFile)).toBe(false);
});

it("starts the task clock only after admission to the shared package cache", async () => {
  const home = await delegationHome();
  await writeAgent(globalAgentsDir(home), agent.name, ['extensions: ["npm:one"]']);
  vi.stubEnv("PI_OFFLINE", "1");
  const empty = { extensions: [], skills: [], prompts: [], themes: [] };
  let finishResolution!: () => void;
  const resolver = vi
    .spyOn(DefaultPackageManager.prototype, "resolveExtensionSources")
    .mockImplementationOnce(() => new Promise((resolve) => (finishResolution = () => resolve(empty))))
    .mockResolvedValue(empty);
  vi.useFakeTimers({ toFake: ["Date"] });
  onTestFinished(() => {
    finishResolution?.();
    resolver.mockRestore();
    vi.useRealTimers();
  });
  const tool = createSubagentTool({
    agentDir: home.agentDir,
    config: { ...DEFAULT_CONFIG, subagentExecution: "foreground" },
    scheduler: createScheduler({ maxConcurrency: 2 }),
  });
  const result = tool.execute(
    "call",
    { tasks: ["First", "Second"].map((task) => ({ agent: agent.name, task })) },
    undefined,
    undefined,
    toolContext(home.cwd) as unknown as ToolContext,
  );
  await vi.waitFor(() => expect(resolver).toHaveBeenCalledTimes(1));

  const [first, second] = tool.board.list();
  const admittedAt = Date.now() + 5000;
  vi.setSystemTime(admittedAt);
  finishResolution();
  await result;

  expect(first).toMatchObject({ status: "running", startedAt: expect.any(Number) });
  expect(second).toMatchObject({ status: "queued" });
  expect(second).not.toHaveProperty("startedAt");
  const { screen } = inspectTasks([second!]);
  expect(screen()).toContain("○ Preparing");
  expect(screen()).not.toContain("Waiting for a crew member slot.");
  expect(tool.board.list()[1]).toMatchObject({ status: "failed", startedAt: admittedAt });
  expect(resolver).toHaveBeenCalledTimes(2);
});

it(
  "leaves the shared cache alone while a remote-package child runs and skips a cancelled waiter",
  suiteTimeout,
  async () => {
    const home = await delegationHome();
    const guard = await writeFileIn(home.cwd, "guard.mjs", "export default () => {};");
    const remote = declared(home, ["npm:one"]);
    const nativeResolve = DefaultPackageManager.prototype.resolveExtensionSources;
    const resolveSource = vi
      .spyOn(DefaultPackageManager.prototype, "resolveExtensionSources")
      .mockImplementation(function (this: DefaultPackageManager, _sources, options) {
        return nativeResolve.call(this, [guard], options);
      });
    onTestFinished(() => resolveSource.mockRestore());
    const first = await standInPi([{ ready: true }, { hang: true }]);
    const active = await startUntilReady(first, { agent: remote, agentDir: home.agentDir });
    const next = await standInPi([]);
    const controller = new AbortController();
    const queued = runAgent(runOptions(next, { agent: remote, agentDir: home.agentDir, signal: controller.signal }));

    expect(resolveSource).toHaveBeenCalledTimes(1);
    controller.abort();
    await expect(queued).resolves.toMatchObject({ status: "cancelled" });
    active.abort();
    await expect(active.running).resolves.toMatchObject({ status: "cancelled" });
    expect(resolveSource).toHaveBeenCalledTimes(1);
    expect(existsSync(next.invocationFile)).toBe(false);
  },
);
