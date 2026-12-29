import { join } from "node:path";
import { getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai";
import { SessionManager, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { openPi } from "./support/display.js";
import { suiteTimeout } from "./support/ownership.js";
import { writeSettings } from "./support/settings.js";
import { managedCommands, shellHome, shellSession } from "./support/shell-session.js";

vi.mock("../src/runner.js");

const managed = ["taskcrew_command", "taskcrew_output"];
const commandGuidance = /taskcrew_command[^\n]*foreground|foreground[^\n]*taskcrew_command/i;

async function modelRequest(pi: Awaited<ReturnType<typeof shellSession>>) {
  await pi.prompt();
  const { messages } = pi.requests.at(-1)!;
  return {
    tools: getCurrentTools(messages)
      .map(({ name }) => name)
      .sort(),
    system: getCurrentSystemPrompt(messages),
  };
}

it.each([
  ["live", "before"],
  ["live", "after"],
  ["per-turn", "before"],
  ["per-turn", "after"],
] as const)(
  "keeps the model request read-only with a %s selection made %s TaskCrew",
  suiteTimeout,
  async (selection, order) => {
    const restrict: ExtensionFactory = (pi) => {
      pi.on("before_agent_start", ({ systemPromptOptions }) => {
        if (selection === "live") pi.setActiveTools(["read"]);
        else systemPromptOptions.selectedTools = ["read"];
      });
    };
    const pi = await shellSession(await shellHome(), { [order]: [restrict] });
    expect(pi.session.getActiveToolNames()).toEqual(expect.arrayContaining(["read", "bash", "edit", ...managed]));

    const request = await modelRequest(pi);
    expect(request.tools).toEqual(["read"]);
    expect(request.system).not.toContain("taskcrew_command");
    if (selection === "live") expect(pi.session.getActiveToolNames()).toEqual(["read"]);
  },
);

it.each(["startup", "resume"])(
  "offers eligible managed tools on %s of a session saved before activation",
  suiteTimeout,
  async (event) => {
    const home = await shellHome({ commands: { permission: "off" } });
    const sessionManager = SessionManager.create(home.cwd, join(home.agentDir, "sessions"));
    const original = await shellSession(home, { sessionManager });
    original.session.setActiveToolsByName(original.session.getActiveToolNames().filter((name) => name !== "edit"));
    const previous = await modelRequest(original);
    expect(previous.tools).toContain("bash");
    expect(previous.tools).not.toContain("edit");
    for (const name of managed) expect(previous.tools).not.toContain(name);
    await original.close();

    const file = sessionManager.getSessionFile()!;
    await writeSettings(home.agentDir, managedCommands);
    const expected = [...previous.tools, ...managed].sort();
    if (event === "startup") {
      const opened = await shellSession(home, { sessionManager: SessionManager.open(file) });
      const request = await modelRequest(opened);
      expect(request.tools).toEqual(expected);
      expect(request.system).toMatch(commandGuidance);
    } else {
      const pi = await openPi(home);
      expect(await pi.runtime.switchSession(file)).toEqual({ cancelled: false });
      expect(pi.runtime.session.getActiveToolNames().sort()).toEqual(expected);
    }
  },
);

it.each([
  { transition: "tree", reload: false, readOnly: false },
  { transition: "tree and reload", reload: true, readOnly: false },
  { transition: "tree and reload under a live read-only policy", reload: true, readOnly: true },
])(
  "respects current tool eligibility and guidance on a turn predating activation after $transition",
  suiteTimeout,
  async ({ reload, readOnly }) => {
    const home = await shellHome({ commands: { permission: "off" } });
    const sessionManager = SessionManager.inMemory(home.cwd);
    let restricted = false;
    const policy: ExtensionFactory = (pi) => {
      const limit = () => {
        if (restricted) pi.setActiveTools(["read"]);
      };
      pi.on("session_tree", limit);
      pi.on("session_start", limit);
    };
    const pi = await shellSession(home, { sessionManager, before: [policy] });
    pi.session.setActiveToolsByName(pi.session.getActiveToolNames().filter((name) => name !== "edit"));
    const previous = await modelRequest(pi);
    const preActivation = sessionManager.getLeafId()!;
    for (const name of managed) expect(previous.tools).not.toContain(name);
    expect(previous.system).not.toContain("taskcrew_command");

    await writeSettings(home.agentDir, managedCommands);
    await pi.session.reload();
    const expected = [...previous.tools, ...managed].sort();
    expect((await modelRequest(pi)).tools).toEqual(expected);

    restricted = readOnly;
    await pi.session.navigateTree(preActivation);
    if (reload) await pi.session.reload();
    const request = await modelRequest(pi);
    expect(request.tools).toEqual(readOnly ? ["read"] : expected);
    if (readOnly) expect(request.system).not.toContain("taskcrew_command");
    else expect(request.system).toMatch(commandGuidance);
  },
);

it(
  "withdraws managed tools on reload with Off and restores only policy-suspended tools with Allow",
  suiteTimeout,
  async () => {
    const home = await shellHome();
    const pi = await shellSession(home);
    const { tools: initial } = await modelRequest(pi);
    expect(initial).toEqual(expect.arrayContaining(managed));

    const withoutOutput = initial.filter((name) => name !== "taskcrew_output");
    pi.session.setActiveToolsByName(withoutOutput);
    await writeSettings(home.agentDir, { commands: { permission: "off" } });
    await pi.session.reload();
    const native = initial.filter((name) => !managed.includes(name));
    expect((await modelRequest(pi)).tools).toEqual(native);

    await writeSettings(home.agentDir, managedCommands);
    await pi.session.reload();
    expect((await modelRequest(pi)).tools).toEqual(withoutOutput);
  },
);

it("keeps stale managed tools out of requests on Off restore and reload", suiteTimeout, async () => {
  const home = await shellHome({ commands: { permission: "off" } });
  const sessionManager = SessionManager.inMemory(home.cwd);
  const original = await shellSession(home, { sessionManager });
  const { tools: native } = await modelRequest(original);
  expect(native.some((name) => managed.includes(name))).toBe(false);
  await original.close();
  const branch = sessionManager.appendMessage({
    role: "system",
    content: "",
    timestamp: Date.now(),
    toolsAdded: managed.map((name) => ({ name, description: name, parameters: { type: "object" } })),
  });

  const resumed = await shellSession(home, { sessionManager });
  expect((await modelRequest(resumed)).tools).toEqual(native);
  await resumed.session.navigateTree(branch);
  expect((await modelRequest(resumed)).tools).toEqual(native);

  resumed.session.setActiveToolsByName([...native, ...managed]);
  await resumed.session.reload();
  expect((await modelRequest(resumed)).tools).toEqual(native);
});

it("does not re-enable a disabled managed tool on reload or when restoring its branch", suiteTimeout, async () => {
  const home = await shellHome();
  const sessionManager = SessionManager.inMemory(home.cwd);
  const pi = await shellSession(home, { sessionManager });
  const { tools: initial } = await modelRequest(pi);
  expect(initial).toEqual(expect.arrayContaining(managed));
  const original = sessionManager.getLeafId()!;
  const restricted = initial.filter((name) => !["taskcrew_command", "read"].includes(name));
  pi.session.setActiveToolsByName(restricted);
  await pi.session.reload();
  expect((await modelRequest(pi)).tools).toEqual(restricted);
  const branch = sessionManager.getLeafId()!;
  await pi.session.navigateTree(original);
  expect((await modelRequest(pi)).tools).toEqual(initial);
  await pi.session.navigateTree(branch);
  expect((await modelRequest(pi)).tools).toEqual(restricted);
});
