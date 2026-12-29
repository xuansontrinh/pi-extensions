import { randomUUID } from "node:crypto";
import { chmod, readFile } from "node:fs/promises";
import { join } from "node:path";
import { getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai";
import { createBashToolDefinition, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { expect, it, onTestFinished, vi } from "vitest";
import * as processOwnership from "../src/process-ownership.js";
import { delegationHome } from "./support/delegation.js";
import { gate } from "./support/display.js";
import { suiteTimeout } from "./support/ownership.js";
import { patient } from "./support/readiness.js";
import { writeSettings } from "./support/settings.js";
import { approvalDialog, expectReceipt, heldCommand, shellHome, shellSession } from "./support/shell-session.js";
import { within } from "./support/task-lifecycle.js";
import { withPendingWork, writeFileIn } from "./support/temp-dir.js";

const original = "printf unauthorized > forbidden";
const edited = "printf permitted > edited; printf result-before-filter";
const filtered = "Result replaced by policy";

it.each(["ask", "allow"])(
  "%s honors managed call denials and edits and applies result filters to the foreground response",
  suiteTimeout,
  async (permission) => {
    const home = await shellHome({ commands: { permission } });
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

    const result = await command("taskcrew_command", { command: "printf unedited > unedited" }, "edited");
    const denied = await command("taskcrew_command", { command: original, background: true }, "denied");

    expect(result).toMatchObject({ isError: false, text: filtered });
    expect(lifecycle.inspect(1)?.output).toContain("result-before-filter");
    expect(denied).toMatchObject({ isError: true, text: expect.stringContaining("Denied by command policy") });
    expect(calls.mock.calls).toEqual([["taskcrew_command"], ["taskcrew_command"]]);
    if (permission === "ask") {
      expect(approve).toHaveBeenCalledOnce();
      expect(approve.mock.calls.flat().join("\n")).toContain(edited);
      expect(approve.mock.calls.flat().join("\n")).toContain(home.cwd);
    } else {
      expect(approve).not.toHaveBeenCalled();
    }
    await expect(readFile(join(home.cwd, "edited"), "utf8")).resolves.toBe("permitted");
    for (const file of ["unedited", "forbidden"]) {
      await expect(readFile(join(home.cwd, file))).rejects.toMatchObject({ code: "ENOENT" });
    }
  },
);

it.each([{ timeout: -1 }, { background: "true" }, { command: "" }])(
  "rejects invalid final input from a Pi call hook before asking or launching: %j",
  suiteTimeout,
  async (invalid) => {
    const home = await shellHome({ commands: { permission: "ask" } });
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

it.each(["declined", "cancelled", "unavailable"])(
  "does not launch when approval is %s",
  suiteTimeout,
  async (choice) => {
    const home = await shellHome({ commands: { permission: "ask" } });
    const requested = gate();
    const answer = gate();
    const confirm = vi.fn(async () => {
      requested.open();
      await answer.opened;
      if (choice === "unavailable") throw new Error("No approval response");
      return choice === "cancelled";
    });
    const { lifecycle, results, session, startCommand } = await shellSession(home, {
      after: [approvalDialog(confirm)],
    });

    await withPendingWork(async (track) => {
      const turn = startCommand(
        track,
        "taskcrew_command",
        { command: original, background: true },
        "approval",
        answer.open,
      );
      await within(Promise.race([requested.opened, turn]), "the approval dialog");
      expect(confirm).toHaveBeenCalledOnce();
      expect(results).toHaveLength(0);
      expect(lifecycle.move(1)).toBe(false);
      const abort = choice === "cancelled" ? track(session.abort(), answer.open) : undefined;
      answer.open();
      await within(turn, "the refused command turn");
      await abort;

      if (choice !== "cancelled") expect(results[0]).toMatchObject({ isError: true });
      expect(["queued", "running", "completed"]).not.toContain(lifecycle.inspect(1)?.status);
      await expect(readFile(join(home.cwd, "forbidden"))).rejects.toMatchObject({ code: "ENOENT" });
    });
  },
);

it(
  "runs the response hook for the move receipt once without reapproval or filtering late local output",
  suiteTimeout,
  async () => {
    const home = await shellHome({ commands: { permission: "ask" } });
    const approve = vi.fn(async () => true);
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
      "approved",
      "console.log('started');",
      "console.log('late local output');",
    );
    const { lifecycle, result, startCommand } = await shellSession(home, { after: [approvalDialog(approve), hook] });

    await withPendingWork(async (track) => {
      const turn = startCommand(track, "taskcrew_command", { command }, "approved", release);
      await vi.waitFor(() => expect(lifecycle.inspect(1)?.output).toContain("started"), patient);
      expect(lifecycle.move(1)).toBe(true);
      expect(await result("approved")).toMatchObject({ isError: false, text: filtered });
      expectReceipt({ isError: false, text: seen.mock.calls[0]![0] }, 1);
      await within(turn, "the parent reply before late output");
      const final = track(within(lifecycle.wait(1), "the late command result"), release);
      await release();

      expect(await final).toMatchObject({ status: "completed", output: expect.stringContaining("late local output") });
      expect(lifecycle.inspect(1)?.output).toContain("late local output");
      expect(seen).toHaveBeenCalledOnce();
      expect(approve).toHaveBeenCalledOnce();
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

it.each(["rpc", "json", "print"] as const)(
  "does not execute managed commands in %s mode even with Allow",
  suiteTimeout,
  async (mode) => {
    const home = await shellHome();
    const { command, lifecycle } = await shellSession(home, { mode });

    expect(await command("taskcrew_command", { command: original, background: true }, "headless")).toMatchObject({
      isError: true,
    });
    expect(lifecycle.inspect(1)).toBeUndefined();
    await expect(readFile(join(home.cwd, "forbidden"))).rejects.toMatchObject({ code: "ENOENT" });
  },
);

it.skipIf(process.platform === "win32")(
  "does not accept an Allow setting that other users can write",
  suiteTimeout,
  async () => {
    const home = await delegationHome();
    await chmod(await writeSettings(home.agentDir, { commands: { permission: "allow" } }), 0o666);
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
  const observe: ExtensionFactory = (pi) => {
    pi.on("tool_call", ({ toolName }) => {
      calls(toolName);
    });
  };
  const { command, lifecycle } = await shellSession(home, { after: [observe] });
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
    const { session, prompt, requests } = await shellSession(home, { [order]: [instructions] });
    await prompt();
    const available = getCurrentSystemPrompt(requests[0]!.messages);
    expect(available).toContain(marker);
    expect(getCurrentTools(requests[0]!.messages).map(({ name }) => name)).toContain("taskcrew_command");

    const declared = guidelines ?? [];
    await writeSettings(home.agentDir, { commands: { permission: "off" } });
    await session.reload();
    await prompt();
    const unavailable = getCurrentSystemPrompt(requests[1]!.messages);
    expect(unavailable).toContain(marker);
    expect(unavailable).not.toContain("taskcrew_command");

    expect(declared.length, "native taskcrew_command promptGuidelines").toBeGreaterThan(0);
    for (const rule of declared) {
      expect(available).toContain(rule);
      expect(unavailable).not.toContain(rule);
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
      /den(?:ied|ial|y)|refus/i,
      /(?:never|do not|don.t|must not)[^.!?\n]*(?:retry|reroute|bypass|try again|fall back)/i,
    ]) {
      expect(guidance).toMatch(behavior);
    }
  },
);

it.each(["before", "after"] as const)(
  "leaves replacement prompts set %s TaskCrew intact without bypassing Ask approval",
  suiteTimeout,
  async (order) => {
    const replacement = "Respond with a concise summary for this project.";
    const replace: ExtensionFactory = (pi) => {
      pi.on("before_agent_start", () => ({ systemPrompt: replacement }));
    };
    const home = await shellHome({ commands: { permission: "ask" } });
    const approve = vi.fn(async () => false);
    const { prompt, command, lifecycle, requests } = await shellSession(home, {
      before: order === "before" ? [replace] : [],
      after: [...(order === "after" ? [replace] : []), approvalDialog(approve)],
    });
    await prompt();
    expect(getCurrentSystemPrompt(requests[0]!.messages)).toBe(replacement);
    expect(getCurrentTools(requests[0]!.messages).map(({ name }) => name)).toContain("taskcrew_command");

    expect(await command("taskcrew_command", { command: original }, "not-approved")).toMatchObject({ isError: true });
    expect(approve).toHaveBeenCalledOnce();
    expect(lifecycle.inspect(1)).toBeUndefined();
    await expect(readFile(join(home.cwd, "forbidden"))).rejects.toMatchObject({ code: "ENOENT" });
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
