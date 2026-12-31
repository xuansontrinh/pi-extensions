import { join } from "node:path";
import { SessionManager, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { observeConversation, waitForCompletion } from "./support/background-conversation.js";
import { suiteTimeout } from "./support/ownership.js";
import { patient } from "./support/readiness.js";
import { writeSettings } from "./support/settings.js";
import {
  commandGuidance,
  expectManagedHidden,
  expectManagedRefusals,
  expectReceipt,
  expectSelectedTools,
  heldCommand,
  managedCommands,
  managedTools,
  modelRequest,
  nestedCalls,
  setManagedCommands,
  shellHome,
  shellSession,
} from "./support/shell-session.js";
import { within } from "./support/task-lifecycle.js";
import { withPendingWork } from "./support/temp-dir.js";

vi.mock("../src/runner.js");

it.each([
  ["live", "before"],
  ["live", "after"],
  ["per-turn", "before"],
  ["per-turn", "after"],
] as const)(
  "preserves read-only and read-and-Bash requests with a %s selection made %s TaskCrew",
  suiteTimeout,
  async (selection, order) => {
    let selected: string[];
    const restrict: ExtensionFactory = (pi) => {
      pi.on("before_agent_start", ({ systemPromptOptions }) => {
        if (selection === "live") pi.setActiveTools([...selected]);
        else systemPromptOptions.selectedTools = [...selected];
      });
    };
    const pi = await shellSession(await shellHome(), { [order]: [restrict] });
    const active = pi.session.getActiveToolNames();
    expect(active).toEqual(expect.arrayContaining(["read", "bash", "edit", ...managedTools]));
    for (selected of [["read"], ["read", "bash"]]) {
      pi.session.setActiveToolsByName(active);
      const request = await modelRequest(pi);
      expect(request.tools).toEqual([...selected].sort());
      expectManagedHidden(request);
      expect(pi.session.getActiveToolNames()).toEqual(selected);
    }
    expect(pi.selectionWrites).toEqual([]);
  },
);

it.each(["startup", "resume"])(
  "follows Pi's selection on %s of a session saved before activation",
  suiteTimeout,
  async (event) => {
    const home = await shellHome({ commands: { enabled: false } });
    const sessionManager = SessionManager.create(home.cwd, join(home.agentDir, "sessions"));
    const original = await shellSession(home, { sessionManager });
    original.session.setActiveToolsByName(original.session.getActiveToolNames().filter((name) => name !== "edit"));
    const previous = await modelRequest(original);
    expect(previous.tools).toContain("bash");
    expect(previous.tools).not.toContain("edit");
    expectManagedHidden(previous);
    await original.close();

    const file = sessionManager.getSessionFile()!;
    await writeSettings(home.agentDir, managedCommands);
    const pi = await shellSession(home, event === "startup" ? { sessionManager: SessionManager.open(file) } : {});
    if (event === "resume") expect(await pi.runtime.switchSession(file)).toEqual({ cancelled: false });
    await expectSelectedTools(pi);
  },
);

it.each([
  { transition: "tree", reload: false, readOnly: false },
  { transition: "tree and reload", reload: true, readOnly: false },
  { transition: "tree and reload under a live read-only policy", reload: true, readOnly: true },
])("follows Pi on a turn predating activation after $transition", suiteTimeout, async ({ reload, readOnly }) => {
  const home = await shellHome({ commands: { enabled: false } });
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
  const selected = ["read", "bash", ...managedTools];
  pi.session.setActiveToolsByName(selected);
  const previous = await modelRequest(pi);
  const preActivation = sessionManager.getLeafId()!;
  expectManagedHidden(previous);

  await setManagedCommands(pi, "On");
  expect((await modelRequest(pi)).tools).toEqual([...selected].sort());
  restricted = readOnly;
  await pi.session.navigateTree(preActivation);
  if (reload) await pi.session.reload();
  await expectSelectedTools(pi);
  if (readOnly) expect(pi.session.getActiveToolNames()).toEqual(["read"]);
});

it(
  "applies Off and On immediately, preserving explicit removals and the output and completion of an existing task",
  suiteTimeout,
  async () => {
    const home = await shellHome();
    const observed = observeConversation();
    const pi = await shellSession(home, { after: [observed.extension, nestedCalls] });
    const initial = await modelRequest(pi);
    expect(initial.tools).toEqual(expect.arrayContaining(managedTools));
    expect(initial.system).toMatch(commandGuidance);

    const restricted = initial.tools.filter((name) => name !== "edit");
    pi.session.setActiveToolsByName(restricted);
    const work = heldCommand(home.cwd, "off", "console.log('Checking cart');", "console.log('Cart checks complete.');");
    const cancel = heldCommand(home.cwd, "cancel", "console.log('Can still cancel');");
    await withPendingWork(async (track) => {
      const start = (command: string, id: string, release: () => Promise<void>) =>
        pi.startCommand(track, "taskcrew_command", { command, background: true }, id, release);
      const turn = start(work.command, "work", work.release);
      const task = expectReceipt(await pi.result("work"));
      await within(turn, "the parent reply while the first command runs");
      const other = start(cancel.command, "cancel", cancel.release);
      const cancelledTask = expectReceipt(await pi.result("cancel"));
      await within(other, "the parent reply while both commands run");
      await vi.waitFor(() => expect(pi.lifecycle.inspect(task)?.output).toContain("Checking cart"), patient);
      const final = track(pi.lifecycle.wait(task), work.release);
      const cancelled = track(pi.lifecycle.wait(cancelledTask), cancel.release);

      await setManagedCommands(pi, "Off");
      const off = await modelRequest(pi);
      expect(off.tools).toEqual(restricted.filter((name) => !managedTools.includes(name)));
      expectManagedHidden(off);
      expect.soft(pi.session.getActiveToolNames().sort()).toEqual(restricted);
      await expectManagedRefusals(pi, home.cwd, task, "Checking cart");
      expect(pi.lifecycle.inspect(task)).toMatchObject({
        status: "running",
        output: expect.stringContaining("Checking cart"),
      });
      pi.lifecycle.cancel(cancelledTask);
      await expect(within(cancelled, "cancellation while Off")).resolves.toMatchObject({ status: "cancelled" });
      await work.release();
      await expect(within(final, "command finishing while Off")).resolves.toMatchObject({ status: "completed" });
      await waitForCompletion(observed, "Cart checks complete.");
      await within(pi.session.waitForIdle(), "settling the completion turn");

      await setManagedCommands(pi, "On");
      const on = await modelRequest(pi);
      expect(on.tools).toEqual(restricted);
      expect(on.system).toMatch(commandGuidance);
      expect(await pi.command("taskcrew_output", { task }, "visible-output")).toMatchObject({
        isError: false,
        text: expect.stringContaining("Checking cart"),
      });

      const explicitlyRemoved = restricted.filter((name) => name !== "taskcrew_output");
      pi.session.setActiveToolsByName(explicitlyRemoved);
      await setManagedCommands(pi, "Off");
      await setManagedCommands(pi, "On");
      expect((await modelRequest(pi)).tools).toEqual(explicitlyRemoved);
      expect(await pi.command("taskcrew_command", { command: "printf enabled" }, "enabled")).toMatchObject({
        isError: false,
        text: expect.stringContaining("enabled"),
      });
      expect(pi.selectionWrites).toEqual([]);
    });
  },
);

it("keeps stale managed tools out of requests on Off restore and reload", suiteTimeout, async () => {
  const home = await shellHome({ commands: { enabled: false } });
  const sessionManager = SessionManager.inMemory(home.cwd);
  const original = await shellSession(home, { sessionManager });
  const { tools: native } = await modelRequest(original);
  expect(native.some((name) => managedTools.includes(name))).toBe(false);
  await original.close();
  const branch = sessionManager.appendMessage({
    role: "system",
    content: "",
    timestamp: Date.now(),
    toolsAdded: managedTools.map((name) => ({ name, description: name, parameters: { type: "object" } })),
  });

  const resumed = await shellSession(home, { sessionManager });
  async function expectOff() {
    const request = await modelRequest(resumed);
    expect(request.tools).toEqual(native);
    expectManagedHidden(request);
  }
  await expectOff();
  await resumed.session.navigateTree(branch);
  await expectOff();
  resumed.session.setActiveToolsByName([...native, ...managedTools]);
  await resumed.session.reload();
  await expectOff();
  expect(resumed.selectionWrites).toEqual([]);
});

it("follows Pi's command and output selections across reload and branch changes", suiteTimeout, async () => {
  const home = await shellHome();
  const sessionManager = SessionManager.inMemory(home.cwd);
  const pi = await shellSession(home, { sessionManager });
  const { tools: initial } = await modelRequest(pi);
  expect(initial).toEqual(expect.arrayContaining(managedTools));
  const original = sessionManager.getLeafId()!;
  const restricted = initial.filter((name) => !["taskcrew_command", "read"].includes(name));
  pi.session.setActiveToolsByName(restricted);
  await pi.session.reload();
  await expectSelectedTools(pi);
  const branch = sessionManager.getLeafId()!;
  await pi.session.navigateTree(original);
  await expectSelectedTools(pi);
  await pi.session.navigateTree(branch);
  await expectSelectedTools(pi);
});
