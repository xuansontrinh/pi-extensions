import { randomUUID } from "node:crypto";
import { chmod, readFile } from "node:fs/promises";
import { join } from "node:path";
import { getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import {
  createBashToolDefinition,
  createCodemodeExtension,
  getShellConfig,
  type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import { expect, it, onTestFinished, vi } from "vitest";
import * as processOwnership from "../src/process-ownership.js";
import { completionMessages, observeConversation, waitForCompletion } from "./support/background-conversation.js";
import { delegationHome, holdRuns, waitForStartedTasks, writeProjectAgent } from "./support/delegation.js";
import { gate, scout } from "./support/display.js";
import { scoutHome } from "./support/inspection.js";
import { suiteTimeout } from "./support/ownership.js";
import { patient } from "./support/readiness.js";
import { writeSettings } from "./support/settings.js";
import {
  approvalDialog,
  expectManagedHidden,
  expectManagedRefusals,
  expectReceipt,
  heldCommand,
  managedTools,
  modelRequest,
  nestedCalls,
  setManagedCommands,
  shellHome,
  shellSession,
} from "./support/shell-session.js";
import { cancelInput, controlTool, startCrewTask } from "./support/task-control.js";
import { within } from "./support/task-lifecycle.js";
import { withPendingWork, writeFileIn } from "./support/temp-dir.js";

const original = "printf unauthorized > forbidden";
vi.mock("../src/runner.js");

const edited = "printf permitted >> edited; printf result-before-filter";
const filtered = "Result replaced by policy";

it(
  "runs authorized commands repeatedly without a TaskCrew dialog, honoring Pi call edits, denials and result filters",
  suiteTimeout,
  async () => {
    const home = await shellHome();
    const approve = vi.fn(async () => true);
    const calls = vi.fn();
    const hook: ExtensionFactory = (pi) => {
      pi.on("tool_call", (event) => {
        calls(event.toolName);
        if (event.toolName !== "taskcrew_command") return;
        if (event.input.command === original) return { block: true, reason: "Denied by command policy" };
        event.input.command = edited;
      });
      pi.on("tool_result", (event) => {
        if (event.toolName !== "taskcrew_command" || event.isError) return;
        return { content: [{ type: "text", text: filtered }] };
      });
    };
    const { command, lifecycle } = await shellSession(home, { after: [hook, approvalDialog(approve)] });

    for (const id of ["first", "second"]) {
      const result = await command("taskcrew_command", { command: "printf unedited > unedited" }, id);
      expect(result).toMatchObject({ isError: false, text: filtered });
    }
    expect(lifecycle.inspect(1)?.output).toContain("result-before-filter");
    const denied = await command("taskcrew_command", { command: original, background: true }, "denied");
    expect(denied).toMatchObject({ isError: true, text: expect.stringContaining("Denied by command policy") });
    expect(calls.mock.calls).toEqual([["taskcrew_command"], ["taskcrew_command"], ["taskcrew_command"]]);
    expect(approve).not.toHaveBeenCalled();
    await expect(readFile(join(home.cwd, "edited"), "utf8")).resolves.toBe("permittedpermitted");
    for (const file of ["unedited", "forbidden"]) {
      await expect(readFile(join(home.cwd, file))).rejects.toMatchObject({ code: "ENOENT" });
    }
  },
);

it.each([{ timeout: -1 }, { background: "true" }, { command: "" }])(
  "rejects invalid final input from a Pi call hook before asking or launching: %j",
  suiteTimeout,
  async (invalid) => {
    const home = await shellHome();
    const approve = vi.fn(async () => true);
    const edit = vi.fn((input: object) => Object.assign(input, invalid));
    const hook: ExtensionFactory = (pi) => {
      pi.on("tool_call", ({ toolName, input }) => {
        if (toolName === "taskcrew_command") edit(input);
      });
    };
    const { command, lifecycle } = await shellSession(home, { after: [hook, approvalDialog(approve)] });

    expect(await command("taskcrew_command", { command: original }, "invalid")).toMatchObject({ isError: true });
    expect(edit).toHaveBeenCalledOnce();
    expect(approve).not.toHaveBeenCalled();
    expect(lifecycle.inspect(1)).toBeUndefined();
    await expect(readFile(join(home.cwd, "forbidden"))).rejects.toMatchObject({ code: "ENOENT" });
  },
);

it("does not launch if Pi cancels the turn while an extension decision is pending", suiteTimeout, async () => {
  const home = await shellHome();
  const requested = gate();
  const answer = gate();
  const decision: ExtensionFactory = (pi) => {
    pi.on("tool_call", async ({ toolName }) => {
      if (toolName !== "taskcrew_command") return;
      requested.open();
      await answer.opened;
    });
  };
  const { lifecycle, results, session, startCommand } = await shellSession(home, { after: [decision] });

  await withPendingWork(async (track) => {
    const turn = startCommand(
      track,
      "taskcrew_command",
      { command: original, background: true },
      "decision",
      answer.open,
    );
    await within(Promise.race([requested.opened, turn]), "the pending Pi hook");
    expect(results).toHaveLength(0);
    expect(lifecycle.move(1)).toBe(false);
    const abort = track(session.abort(), answer.open);
    answer.open();
    await within(Promise.all([turn, abort]), "the cancelled tool turn");

    expect(["queued", "running", "completed"]).not.toContain(lifecycle.inspect(1)?.status);
    await expect(readFile(join(home.cwd, "forbidden"))).rejects.toMatchObject({ code: "ENOENT" });
  });
});

it("keeps crew trust approval separate from managed command opt-in", suiteTimeout, async () => {
  const home = await shellHome();
  await writeProjectAgent(home, "scout");
  const confirm = vi.fn(async () => false);
  const runs = holdRuns();
  const pi = await shellSession(home, { after: [approvalDialog(confirm)] });

  expect(await pi.command("taskcrew_command", { command: "printf local" }, "command")).toMatchObject({
    isError: false,
  });
  expect(confirm).not.toHaveBeenCalled();
  expect(await pi.command("subagent", scout("Review project changes."), "crew")).toMatchObject({ isError: true });
  expect(confirm).toHaveBeenCalledOnce();
  expect(runs).toHaveLength(0);
});

it(
  "runs the result hook only on the move receipt and preserves late local output and the completion message",
  suiteTimeout,
  async () => {
    const home = await shellHome();
    const approve = vi.fn(async () => true);
    const observed = observeConversation();
    const seen = vi.fn();
    const hook: ExtensionFactory = (pi) => {
      pi.on("tool_result", (event) => {
        if (event.toolName !== "taskcrew_command") return;
        seen(event.content.map((block) => (block.type === "text" ? block.text : "")).join(""));
        return { content: [{ type: "text", text: filtered }] };
      });
    };
    const { command, release } = heldCommand(
      home.cwd,
      "movable",
      "console.log('started');",
      "console.log('late local output');",
    );
    const { lifecycle, result, session, startCommand } = await shellSession(home, {
      after: [approvalDialog(approve), hook, observed.extension],
    });

    await withPendingWork(async (track) => {
      const turn = startCommand(track, "taskcrew_command", { command }, "movable", release);
      await vi.waitFor(() => expect(lifecycle.inspect(1)?.output).toContain("started"), patient);
      expect(lifecycle.move(1)).toBe(true);
      expect(await result("movable")).toMatchObject({ isError: false, text: filtered });
      expectReceipt({ isError: false, text: seen.mock.calls[0]![0] }, 1);
      await within(turn, "the parent reply before late output");
      const final = track(within(lifecycle.wait(1), "the late command result"), release);
      await release();

      expect(await final).toMatchObject({ status: "completed", output: expect.stringContaining("late local output") });
      expect(lifecycle.inspect(1)?.output).toContain("late local output");
      const request = await waitForCompletion(observed, "late local output");
      expect(completionMessages(request, "late local output")).toHaveLength(1);
      await within(session.waitForIdle(), "settling the background completion turn");
      expect(seen).toHaveBeenCalledOnce();
      expect(approve).not.toHaveBeenCalled();
    });
  },
);

it("does not run with a disabled Bash or managed command tool", suiteTimeout, async () => {
  const home = await shellHome();
  const { session, command, lifecycle, prompt, requests } = await shellSession(home);
  const active = session.getActiveToolNames();
  expect(active).toEqual(expect.arrayContaining(["taskcrew_command", "bash"]));
  for (const tool of ["bash", "taskcrew_command"]) {
    session.setActiveToolsByName(active.filter((name) => name !== tool));
    expect((await command("taskcrew_command", { command: original }, tool)).isError).toBe(true);
    expect(session.getActiveToolNames()).not.toContain(tool);
    await prompt();
    expect(getCurrentSystemPrompt(requests.at(-1)!.messages)).not.toContain("taskcrew_command");
  }
  expect(lifecycle.inspect(1)).toBeUndefined();
  await expect(readFile(join(home.cwd, "forbidden"))).rejects.toMatchObject({ code: "ENOENT" });
});

it(
  "does not provide a replacement execution path in a Pi session started with only the read tool",
  suiteTimeout,
  async () => {
    const home = await shellHome();
    const { session, command, lifecycle } = await shellSession(home, { tools: ["read"] });

    expect(session.getActiveToolNames()).not.toContain("bash");
    expect(await command("taskcrew_command", { command: original }, "read-only")).toMatchObject({ isError: true });
    expect(lifecycle.inspect(1)).toBeUndefined();
    await expect(readFile(join(home.cwd, "forbidden"))).rejects.toMatchObject({ code: "ENOENT" });
  },
);

it.each(["before", "after"] as const)(
  "preserves the custom Bash backend registered %s TaskCrew without routing a managed request to it or to the host",
  suiteTimeout,
  async (order) => {
    const home = await shellHome();
    const remote = vi.fn();
    const backend: ExtensionFactory = (pi) => {
      pi.registerTool(
        createBashToolDefinition(home.cwd, {
          operations: {
            async exec(command, cwd, { onData }) {
              remote(command, cwd);
              onData(Buffer.from("Result from the custom backend"));
              return { exitCode: 0 };
            },
          },
        }),
      );
    };
    const { command, lifecycle, requests } = await shellSession(home, { [order]: [backend] });

    expect(await command("bash", { command: original }, "native")).toMatchObject({
      isError: false,
      text: "Result from the custom backend",
    });
    expect(await command("taskcrew_command", { command: original, background: true }, "unsupported")).toMatchObject({
      isError: true,
    });
    expect(remote).toHaveBeenCalledExactlyOnceWith(original, home.cwd);
    expect(getCurrentSystemPrompt(requests.at(-1)!.messages)).not.toContain("taskcrew_command");
    expect(lifecycle.inspect(1)).toBeUndefined();
    await expect(readFile(join(home.cwd, "forbidden"))).rejects.toMatchObject({ code: "ENOENT" });
  },
);

function observeToolCalls(calls: (name: string) => void): ExtensionFactory {
  return (pi) => {
    pi.on("tool_call", ({ toolName }) => {
      calls(toolName);
    });
  };
}

it.each(["shellPath", "shellCommandPrefix"] as const)(
  "refuses managed commands without retrying when Pi has a configured %s and native Bash",
  suiteTimeout,
  async (setting) => {
    const home = await shellHome();
    const calls = vi.fn();
    const shellSettings =
      setting === "shellPath"
        ? { shellPath: getShellConfig().shell }
        : { shellCommandPrefix: "printf prefix > prefix;" };
    const pi = await shellSession(home, { shellSettings, after: [observeToolCalls(calls), nestedCalls] });
    const { settingsManager } = pi.session;
    expect(settingsManager.getShellPath()).toBe(shellSettings.shellPath);
    expect(settingsManager.getShellCommandPrefix()).toBe(shellSettings.shellCommandPrefix);
    expect(pi.session.getActiveToolNames()).toContain("bash");
    expectManagedHidden(await modelRequest(pi));
    await expectManagedRefusals(pi, home.cwd, 1);
    expect(calls).not.toHaveBeenCalledWith("bash");
    expect(pi.lifecycle.inspect(1)).toBeUndefined();
    await expect(readFile(join(home.cwd, "prefix"))).rejects.toMatchObject({ code: "ENOENT" });
  },
);

it.each(["rpc", "json", "print"] as const)(
  "does not execute managed commands in %s mode even with trusted opt-in",
  suiteTimeout,
  async (mode) => {
    const home = await shellHome();
    const pi = await shellSession(home, { mode, after: [nestedCalls] });
    pi.session.setActiveToolsByName([...new Set([...pi.session.getActiveToolNames(), ...managedTools])]);
    expectManagedHidden(await modelRequest(pi));
    expect(await pi.command("taskcrew_command", { command: original, background: true }, "headless")).toMatchObject({
      isError: true,
    });
    await expectManagedRefusals(pi, home.cwd, 1);
    expect(pi.lifecycle.inspect(1)).toBeUndefined();
  },
);

it.skipIf(process.platform === "win32")(
  "does not accept an On setting that other users can write",
  suiteTimeout,
  async () => {
    const home = await delegationHome();
    await chmod(await writeSettings(home.agentDir, { commands: { enabled: true } }), 0o666);
    const { command, lifecycle } = await shellSession(home);

    expect(await command("taskcrew_command", { command: original }, "unsafe-settings")).toMatchObject({
      isError: true,
    });
    expect(lifecycle.inspect(1)).toBeUndefined();
    await expect(readFile(join(home.cwd, "forbidden"))).rejects.toMatchObject({ code: "ENOENT" });
  },
);

it("refuses before launch when owned process setup fails without retrying through Bash", suiteTimeout, async () => {
  const home = await shellHome();
  const calls = vi.fn();
  const { command, lifecycle } = await shellSession(home, { after: [observeToolCalls(calls)] });
  const prepare = vi.spyOn(processOwnership, "ownedLaunch").mockImplementation(() => {
    throw Object.assign(new Error("Process ownership setup unavailable"), { code: "EPERM" });
  });
  onTestFinished(() => void prepare.mockRestore());

  const refused = await command("taskcrew_command", { command: original, background: true }, "no-ownership");

  expect(prepare, "the owned launch must be attempted before any command runs").toHaveBeenCalledOnce();
  expect(refused).toMatchObject({ isError: true, text: expect.stringMatching(/ownership|safely (?:start|launch)/i) });
  expect(calls.mock.calls).toEqual([["taskcrew_command"]]);
  expect(["queued", "running", "completed"]).not.toContain(lifecycle.inspect(1)?.status);
  await expect(readFile(join(home.cwd, "forbidden"))).rejects.toMatchObject({ code: "ENOENT" });
});

it(
  "does not advertise or launch managed commands from a restricted crew helper even in TUI mode",
  suiteTimeout,
  async () => {
    const home = await shellHome();
    vi.stubEnv(processOwnership.RUN_MARKER_VARIABLE, randomUUID());
    const { command, lifecycle, requests } = await shellSession(home);

    expect(await command("bash", { command: "printf native-helper" }, "native-helper")).toMatchObject({
      isError: false,
      text: "native-helper",
    });
    expect(await command("taskcrew_command", { command: original }, "restricted-helper")).toMatchObject({
      isError: true,
    });
    expect(getCurrentSystemPrompt(requests[0]!.messages)).not.toContain("taskcrew_command");
    expect(lifecycle.inspect(1)).toBeUndefined();
    await expect(readFile(join(home.cwd, "forbidden"))).rejects.toMatchObject({ code: "ENOENT" });
  },
);

it("refuses restricted helper control of a directly launched running crew member", suiteTimeout, async () => {
  const pi = await shellSession(await scoutHome());
  const runs = holdRuns();
  await withPendingWork(async (track) => {
    const task = await startCrewTask(pi, track, "Review the checkout flow");
    await waitForStartedTasks(runs, 1);
    expect((await modelRequest(pi)).tools).toContain(controlTool);
    vi.stubEnv(processOwnership.RUN_MARKER_VARIABLE, process.env[processOwnership.RUN_MARKER_VARIABLE] ?? randomUUID());

    const result = await pi.command(controlTool, cancelInput(task), "restricted-control");

    expect(result).toMatchObject({ isError: true, text: expect.stringContaining("unavailable in restricted helpers") });
    expect(runs[0]!.options.signal?.aborted).toBe(false);
    expect(pi.lifecycle.inspect(task)?.status).toBe("running");
  });
});

it("does not grant command access in an untrusted Pi project", suiteTimeout, async () => {
  const home = await shellHome();
  await writeFileIn(home.cwd, ".pi/settings.json", "{}");
  const trust = vi.fn();
  const observe: ExtensionFactory = (pi) => {
    pi.on("session_start", (_event, ctx) => {
      trust(ctx.isProjectTrusted());
    });
  };
  const { command, lifecycle } = await shellSession(home, {
    projectTrusted: false,
    after: [observe],
  });

  expect(trust).toHaveBeenCalledExactlyOnceWith(false);
  expect(await command("taskcrew_command", { command: original }, "untrusted")).toMatchObject({ isError: true });
  expect(lifecycle.inspect(1)).toBeUndefined();
  await expect(readFile(join(home.cwd, "forbidden"))).rejects.toMatchObject({ code: "ENOENT" });
});

it.each(["before", "after"] as const)(
  "adds native command guidance to standard requests without losing instructions registered %s TaskCrew",
  suiteTimeout,
  async (order) => {
    const marker = "Use the project glossary when naming new files.";
    let guidelines: readonly string[] | undefined;
    const instructions: ExtensionFactory = (pi) => {
      pi.on("before_agent_start", ({ systemPromptOptions }) => {
        systemPromptOptions.promptGuidelines.push(marker);
        guidelines = pi.getAllTools().find(({ name }) => name === "taskcrew_command")?.promptGuidelines;
      });
    };
    const home = await shellHome();
    const pi = await shellSession(home, { [order]: [instructions] });
    const available = await modelRequest(pi);
    expect(available.system).toContain(marker);
    expect(available.tools).toEqual(expect.arrayContaining(managedTools));
    const declared = guidelines ?? [];
    pi.session.setActiveToolsByName(["bash", "taskcrew_output"]);
    const outputOnly = await modelRequest(pi);
    expect(outputOnly.tools).toEqual(["bash", "taskcrew_output"]);
    expect(outputOnly.system).toContain(marker);
    expect(outputOnly.system).not.toContain("taskcrew_command");

    await writeSettings(home.agentDir, { commands: { enabled: false } });
    await pi.session.reload();
    pi.session.setActiveToolsByName(available.tools);
    const unavailable = await modelRequest(pi);
    expect(unavailable.system).toContain(marker);
    expectManagedHidden(unavailable);
    expect(declared.length, "native taskcrew_command promptGuidelines").toBeGreaterThan(0);
    for (const rule of declared) {
      expect(available.system.split(rule)).toHaveLength(2);
      expect(outputOnly.system).not.toContain(rule);
      expect(unavailable.system).not.toContain(rule);
    }
    const guidance = declared.join("\n");
    expect(guidance).toContain("taskcrew_command");
    for (const behavior of [
      /\bbash\b[^.!?\n]*(?:quick|routine)|(?:quick|routine)[^.!?\n]*\bbash\b/i,
      /long|slow|time.consuming/i,
      /output[- ]heavy|(?:large|lots of|substantial) output/i,
      /inspect/i,
      /cancel/i,
      /mov(?:e|able|ing)/i,
      /foreground[^.!?\n]*(?:default|unless)|(?:default|start|run)[^.!?\n]*foreground/i,
      /background[^.!?\n]*(?:request|ask)|(?:request|ask)[^.!?\n]*background/i,
      /independent|(?:other|unrelated) work/i,
      /wait[^.!?\n]*(?:depend|prerequis)|(?:depend|prerequis)[^.!?\n]*(?:wait|until|after)/i,
    ]) {
      expect(guidance).toMatch(behavior);
    }
    const refusalRules = guidance
      .split(/[.!?\n]/)
      .filter(
        (rule) =>
          /den(?:ied|ial|y|ies)|refus/i.test(rule) &&
          /(?:never|do not|don.t|must not).*(?:retry|reroute|bypass|try again|fall back|switch)/i.test(rule) &&
          /(?:another|different|any) tool|the other\b|between (?:the )?tools|vice versa|switch tools/i.test(rule),
      );
    const coversBoth = refusalRules.some((rule) => {
      if (/either tool|(?:both|either) directions?|vice versa/i.test(rule)) return true;
      const bash = /\bbash\b/i.test(rule);
      const managed = /taskcrew_command|managed command/i.test(rule);
      return (!bash && !managed) || (bash && managed && /\b(?:or|and)\b/i.test(rule));
    });
    expect(coversBoth, `No switching tools after either tool refuses: ${guidance}`).toBe(true);
  },
);

it("leaves Codemode's own listing and earlier messages intact while Off", suiteTimeout, async () => {
  let listing: string | undefined;
  const observe: ExtensionFactory = (api) => {
    api.on("before_agent_start", ({ systemPromptOptions }) => {
      listing = systemPromptOptions.sections.codemode;
    });
  };
  const home = await shellHome();
  const pi = await shellSession(home, { before: [createCodemodeExtension({ mode: "only" }), observe] });
  const prior = "earlier-managed-result";
  expect((await pi.command("taskcrew_command", { command: `printf ${prior}` }, "prior")).isError).toBe(false);
  await setManagedCommands(pi, "Off");
  pi.session.setActiveToolsByName(["bash", "codemode", ...managedTools]);
  const request = await modelRequest(pi);
  expect(request.tools).toEqual(["codemode"]);
  for (const name of managedTools) expect(listing).toContain(name);
  expect(request.system).toContain(listing);
  expect(pi.requests.at(-1)!.messages).toContainEqual(
    expect.objectContaining({
      role: "toolResult",
      toolName: "taskcrew_command",
      content: expect.arrayContaining([expect.objectContaining({ text: expect.stringContaining(prior) })]),
    }),
  );
});

it.each(["before", "after"] as const)(
  "leaves replacement prompts set %s TaskCrew intact without bypassing Pi command policy",
  suiteTimeout,
  async (order) => {
    const replacement = "Summarize prior taskcrew_command and taskcrew_output calls.";
    let deny = true;
    const replace: ExtensionFactory = (pi) => {
      pi.on("before_agent_start", () => ({ systemPrompt: replacement }));
      pi.on("tool_call", ({ toolName }) => {
        if (deny && toolName === "taskcrew_command") return { block: true, reason: "Denied by command policy" };
      });
    };
    const home = await shellHome();
    const approve = vi.fn(async () => false);
    const pi = await shellSession(home, {
      before: order === "before" ? [replace] : [],
      after: [...(order === "after" ? [replace] : []), approvalDialog(approve), nestedCalls],
    });
    const available = await modelRequest(pi);
    expect(available.system).toBe(replacement);
    expect(available.tools).toContain("taskcrew_command");
    expect(await pi.command("taskcrew_command", { command: original }, "refused")).toMatchObject({
      isError: true,
      text: expect.stringContaining("Denied by command policy"),
    });
    expect(pi.lifecycle.inspect(1)).toBeUndefined();
    deny = false;
    const retained = "private-managed-output";
    expect(await pi.command("nested_command", { command: `printf ${retained}` }, "authorized")).toMatchObject({
      isError: false,
      text: expect.stringContaining(retained),
    });
    await setManagedCommands(pi, "Off");
    pi.session.setActiveToolsByName(available.tools);
    const hidden = await modelRequest(pi);
    expect(hidden.system).toBe(replacement);
    for (const name of managedTools) expect(hidden.tools).not.toContain(name);
    expect(pi.session.getCallableToolNames()).toEqual(expect.arrayContaining(managedTools));
    await expectManagedRefusals(pi, home.cwd, 1, retained);
    expect(approve).not.toHaveBeenCalled();
    expect(pi.lifecycle.inspect(2)).toBeUndefined();
  },
);

it.each(["before", "after"] as const)(
  "leaves native ! and !! outside TaskCrew with a user Bash backend loaded %s it",
  suiteTimeout,
  async (order) => {
    const seen = vi.fn();
    const intercept: ExtensionFactory = (pi) => {
      pi.on("user_bash", ({ command, excludeFromContext }) => {
        seen(command, excludeFromContext);
        return { result: { output: `Native output: ${command}`, exitCode: 0, cancelled: false, truncated: false } };
      });
    };
    const pi = await shellSession(await shellHome(), { [order]: [intercept] });
    for (const [prefix, label] of [
      ["!", "native-visible"],
      ["!!", "native-excluded"],
    ]) {
      pi.press(`${prefix}${label}`);
      pi.press("\r");
      await vi.waitFor(() => expect(pi.history()).toContain(`Native output: ${label}`), patient);
    }
    await pi.prompt();
    expect(seen.mock.calls).toEqual([
      ["native-visible", false],
      ["native-excluded", true],
    ]);
    expect(JSON.stringify(pi.requests[0])).toContain("Native output: native-visible");
    expect(JSON.stringify(pi.requests[0])).not.toContain("Native output: native-excluded");
    expect(pi.lifecycle.inspect(1)).toBeUndefined();
  },
);
