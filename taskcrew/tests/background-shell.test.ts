import { fork } from "node:child_process";
import { once } from "node:events";
import { open, readFile, readdir, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { fauxToolCall } from "@earendil-works/pi-ai";
import { SessionManager, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { completed, globalAgentsDir, holdRuns, waitForStartedTasks, writeAgent } from "./support/delegation.js";
import { scout } from "./support/display.js";
import { exposedIn } from "./support/history.js";
import { isolateTempDir } from "./support/isolated-run.js";
import { suiteTimeout } from "./support/ownership.js";
import { stopOnFinish } from "./support/processes.js";
import { patient } from "./support/readiness.js";
import {
  expectReceipt,
  heldCommand,
  managedCommands,
  shellCommand,
  shellHome,
  shellSession,
} from "./support/shell-session.js";
import { within } from "./support/task-lifecycle.js";
import { withPendingWork, writeFileIn } from "./support/temp-dir.js";

vi.mock("../src/runner.js");

const windows = process.platform === "win32";
const running = { kind: "shell", status: "running" };
const managed = "taskcrew_command";
const output = "taskcrew_output";
const truncated = /truncat\w*\b(?!["']?\s*:\s*false)/i;
const missingOutput =
  /(?:unavailable|missing|gaps?)\b(?!["']?\s*:\s*false)|available["']?\s*:\s*false|not (?:retained|saved)/i;

it.each([{}, { background: false }])(
  "waits for the foreground command's final result with %j",
  suiteTimeout,
  async (input) => {
    const home = await shellHome();
    const { lifecycle, results, result, startCommand } = await shellSession(home);
    const { command, release } = heldCommand(
      home.cwd,
      "foreground",
      "console.log('started');",
      "console.log('foreground answer');",
    );

    await withPendingWork(async (track) => {
      const turn = startCommand(track, managed, { command, ...input }, "foreground", release);
      await vi.waitFor(
        () =>
          expect(lifecycle.inspect(1)).toMatchObject({
            ...running,
            mode: "foreground",
            output: expect.stringContaining("started"),
          }),
        patient,
      );
      expect(results).toHaveLength(0);
      await release();
      await within(turn, "the parent reply after the final result");

      expect(await result("foreground")).toMatchObject({
        isError: false,
        text: expect.stringContaining("foreground answer"),
      });
      expect(lifecycle.inspect(1)).toMatchObject({ kind: "shell", mode: "foreground", status: "completed" });
    });
  },
);

it.each(["background", "foreground"] as const)(
  "releases chat for a running command started in the %s without losing output or repeating its side effects",
  suiteTimeout,
  async (mode) => {
    const home = await shellHome();
    const { lifecycle, results, result, startCommand } = await shellSession(home);
    const { command, release } = heldCommand(
      home.cwd,
      "effect",
      "fs.appendFileSync('starts', 'launch\\n'); console.log('command started');",
      "console.log('command finished');",
    );
    await withPendingWork(async (track) => {
      const turn = startCommand(track, managed, { command, background: mode === "background" }, "held", release);
      await vi.waitFor(() => {
        expect(lifecycle.inspect(1)).toMatchObject({
          ...running,
          mode,
          output: expect.stringContaining("command started"),
        });
      }, patient);
      if (mode === "foreground") {
        expect(results).toHaveLength(0);
        expect(lifecycle.move(1)).toBe(true);
      }
      expectReceipt(await result("held"), 1);
      await within(turn, "the parent reply before the command finishes");
      expect(lifecycle.inspect(1)).toMatchObject({
        ...running,
        mode: "background",
        output: expect.stringContaining("command started"),
      });
      expect(lifecycle.move(1)).toBe(false);
      const final = track(within(lifecycle.wait(1), "the detached command result"), release);

      await release();

      expect(await final).toMatchObject({
        status: "completed",
        output: expect.stringMatching(/command started[\s\S]*command finished/),
      });
      expect(await readFile(join(home.cwd, "starts"), "utf8")).toBe("launch\n");
    });
  },
);

it("does not make the running native Bash tool movable even if sent a background field", suiteTimeout, async () => {
  const home = await shellHome();
  const { lifecycle, result, results, startCommand } = await shellSession(home);
  const { command, release } = heldCommand(
    home.cwd,
    "native",
    "fs.writeFileSync('native.started', '');",
    "console.log('native finished');",
  );
  await withPendingWork(async (track) => {
    const turn = startCommand(track, "bash", { command, background: true }, "native", release);
    await vi.waitFor(() => stat(join(home.cwd, "native.started")), patient);
    expect(lifecycle.inspect(1)).toBeUndefined();
    expect(lifecycle.move(1)).toBe(false);
    expect(results).toHaveLength(0);
    await release();
    await within(turn, "the native Bash result");
    const reply = await result("native");
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text.trim()).toBe("native finished");
  });
});

it(
  "runs foreground and background commands concurrently without freeing or occupying the crew slot",
  suiteTimeout,
  async () => {
    const home = await shellHome({ ...managedCommands, maxConcurrency: 1 });
    await writeAgent(globalAgentsDir(home), "scout");
    const { session, lifecycle, prompt, result } = await shellSession(home);
    const crew = holdRuns();
    const foreground = heldCommand(
      home.cwd,
      "foreground",
      "fs.writeFileSync('foreground.started', '');",
      "console.log('foreground done');",
    );
    const background = heldCommand(
      home.cwd,
      "background",
      "fs.writeFileSync('background.started', '');",
      "console.log('background done');",
    );

    await withPendingWork(async (track) => {
      const turn = track(
        prompt(
          fauxToolCall("subagent", { ...scout("Keep the crew slot"), background: true }, { id: "crew" }),
          fauxToolCall("subagent", { ...scout("Wait for the crew slot"), background: true }, { id: "queued" }),
          fauxToolCall(managed, { command: foreground.command }, { id: "foreground" }),
          fauxToolCall(managed, { command: background.command, background: true }, { id: "background" }),
        ),
        async () => {
          await Promise.all([foreground.release(), background.release()]);
          await session.abort();
          await lifecycle.shutdown();
        },
      );
      const number = expectReceipt(await result("background"));
      const final = track(within(lifecycle.wait(number), "the background command result"), background.release);
      await waitForStartedTasks(crew, 1);
      await vi.waitFor(async () => {
        await Promise.all(["foreground.started", "background.started"].map((file) => stat(join(home.cwd, file))));
      }, patient);
      expect(crew[0]!.options.task).toBe("Keep the crew slot");
      await background.release();
      expect(await final).toMatchObject({ status: "completed", output: expect.stringContaining("background done") });
      expect(crew).toHaveLength(1);
      expect(crew[0]!.finished).toBe(false);
      crew[0]!.finish(completed("crew done"));
      await waitForStartedTasks(crew, 2);
      expect(crew[1]!.options.task).toBe("Wait for the crew slot");

      await foreground.release();

      expect(await result("foreground")).toMatchObject({
        isError: false,
        text: expect.stringContaining("foreground done"),
      });
      expect(crew[1]!.finished).toBe(false);
      crew[1]!.finish(completed("second crew done"));
      await within(turn, "both command calls and the crew acknowledgements");
    });
  },
);

const numberedOutput = (count: number, width = 0) =>
  `for (let i = 1; i <= ${count}; i++) console.log('row-' + String(i).padStart(4, '0') + 'x'.repeat(${width}));`;

const rowsIn = (text: string) => [...text.matchAll(/row-\d{4}/g)].map(([row]) => row);
const textOf = ({ text, details }: { text: string; details: unknown }) => `${text}\n${JSON.stringify(details)}`;

async function tempFiles(temp: string): Promise<string[]> {
  return (await readdir(temp, { withFileTypes: true, recursive: true }))
    .filter((entry) => entry.isFile())
    .map(({ parentPath, name }) => join(parentPath, name));
}

async function logFiles(temp: string): Promise<string[]> {
  const logs = [];
  for (const file of await tempFiles(temp)) {
    const handle = await open(file, "r");
    try {
      const { buffer } = await handle.read(Buffer.alloc(256), 0, 256, 0);
      if (buffer.includes("row-0001")) logs.push(file);
    } finally {
      await handle.close();
    }
  }
  return logs;
}

it.each([
  { count: 2101, width: 0, limit: "lines", oldButRetained: "row-0103" },
  { count: 150, width: 400, limit: "bytes", oldButRetained: "row-0051" },
])(
  `keeps the latest inspector window and a private temporary log on $limit overflow (${windows ? "Windows ACL" : "Unix mode"})`,
  suiteTimeout,
  async ({ count, width, oldButRetained }) => {
    const home = await shellHome({ ...managedCommands, history: { enabled: true } });
    const temp = await isolateTempDir();
    const { close, command: call, lifecycle, requests, result, startCommand } = await shellSession(home);
    const small = await call(managed, { command: "printf small-output" }, "small");
    expect(small.isError, small.text).toBe(false);
    expect(await tempFiles(temp)).toEqual([]);
    const { command, release } = heldCommand(home.cwd, "overflow", numberedOutput(count, width));

    await withPendingWork(async (track) => {
      const turn = startCommand(track, managed, { command }, "overflow", release);
      const last = `row-${String(count).padStart(4, "0")}`;
      await vi.waitFor(() => expect(lifecycle.inspect(2)?.output).toContain(last), patient);
      const view = lifecycle.inspect(2)!;
      expect(view.output).not.toContain("row-0001");
      expect(view.output).toContain(oldButRetained);
      expect(rowsIn(view.output).length).toBeLessThanOrEqual(2000);
      expect(Buffer.byteLength(view.output)).toBeLessThanOrEqual(50 * 1024);
      expect(JSON.stringify(view)).toMatch(truncated);
      expect(JSON.stringify(requests)).not.toContain(last);
      await release();
      await within(turn, "the bounded foreground report");

      const report = await result("overflow");
      expect(report.isError, report.text).toBe(false);
      expect(textOf(report)).toMatch(truncated);
      expect(new Set(rowsIn(textOf(report))).size).toBeLessThanOrEqual(5);
      expect(new Set(rowsIn(JSON.stringify(requests.at(-1)))).size).toBeLessThanOrEqual(5);
      const logs = await logFiles(temp);
      expect(logs).toHaveLength(1);
      expect(await readFile(logs[0]!, "utf8")).toContain("row-0001");
      const directory = dirname(logs[0]!);
      if (windows) {
        expect(await exposedIn(directory)).toEqual([]);
      } else {
        expect((await stat(logs[0]!)).mode & 0o077).toBe(0);
        expect((await stat(directory)).mode & 0o077).toBe(0);
      }
      expect(report.text).not.toContain(logs[0]!);
      expect(JSON.stringify(report.details ?? {})).not.toContain(JSON.stringify(logs[0]!).slice(1, -1));
      const page = await call(output, { task: 2, offset: 1, limit: 1 }, "beginning");
      expect(page).toMatchObject({ isError: false, text: expect.stringContaining("row-0001") });
      const history = await readdir(join(home.agentDir, "taskcrew"), { recursive: true, withFileTypes: true });
      expect(history.filter((entry) => entry.isFile()).map(({ name }) => name)).toEqual(["settings.json"]);
      await close();
      expect(await logFiles(temp)).toEqual([]);
    });
  },
);

it(
  `reclaims an abandoned private log without touching a live owner's log or unrelated temp files (${process.platform})`,
  suiteTimeout,
  async () => {
    const home = await shellHome();
    const temp = await isolateTempDir();
    const command = shellCommand("-e", numberedOutput(2101));
    const fixture = fileURLToPath(new URL("./fixtures/abandoned-command-log.mjs", import.meta.url));
    const parent = stopOnFinish(
      fork(fixture, [home.cwd, home.agentDir, command], { execArgv: [], env: { ...process.env, PI_OFFLINE: "1" } }),
    );
    const exited = once(parent, "exit");
    const ready = once(parent, "message", { signal: AbortSignal.timeout(patient.timeout) });
    const [message] = await Promise.race([ready, exited]);
    expect(message, "the live Pi owner wrote the overflow log").toBe("log written");
    const logs = await logFiles(temp);
    expect(logs).toHaveLength(1);
    const retained = logs[0]!;
    const unrelated = await writeFileIn(temp, "unrelated.log", "not a TaskCrew log");
    const live = await shellSession(home);
    const liveResult = await live.command(managed, { command }, "live-owner");
    expect(liveResult.isError, liveResult.text).toBe(false);
    const currentLogs = await logFiles(temp);
    expect(currentLogs).toHaveLength(2);
    expect(currentLogs).toContain(retained);
    const liveLog = currentLogs.find((log) => log !== retained)!;

    expect(parent.kill("SIGKILL")).toBe(true);
    await within(exited, "the abandoned log owner's exit");
    await expect(stat(retained)).resolves.toBeDefined();
    const next = await shellSession(home);
    const nextResult = await next.command(managed, { command }, "reclaim");
    expect(nextResult.isError, nextResult.text).toBe(false);
    await vi.waitFor(async () => {
      await expect(stat(retained)).rejects.toMatchObject({ code: "ENOENT" });
    }, patient);
    expect(await logFiles(temp)).toContain(liveLog);
    expect(await readFile(unrelated, "utf8")).toBe("not a TaskCrew log");
  },
);

it.each([
  { code: 0, width: 0, lines: 5, chars: 500 },
  { code: 0, width: 300, lines: 5, chars: 500 },
  { code: 7, width: 0, lines: 15, chars: 1500 },
  { code: 7, width: 300, lines: 15, chars: 1500 },
])(
  "limits automatic excerpts to $lines lines or $chars characters at exit $code (width $width)",
  suiteTimeout,
  async ({ code, width, lines, chars }) => {
    const { command, lifecycle } = await shellSession(await shellHome());
    const reply = await command(
      managed,
      { command: shellCommand("-e", `${numberedOutput(25, width)} process.exitCode = ${code};`) },
      "excerpt",
    );

    expect(reply.isError, reply.text).toBe(code !== 0);
    expect(lifecycle.inspect(1)).toMatchObject({ status: code === 0 ? "completed" : "failed" });
    expect(rowsIn(reply.text).length).toBeGreaterThan(0);
    expect(rowsIn(reply.text).length).toBeLessThanOrEqual(lines);
    expect((reply.text.match(/row-\d{4}x*/g) ?? []).join("\n").length).toBeLessThanOrEqual(chars);
    const report = textOf(reply);
    expect(report).toMatch(truncated);
    expect(report).toMatch(code === 0 ? /completed|success/i : /failed|failure/i);
    expect(report).toMatch(new RegExp(`exit(?:[ _-]?(?:code|status))?["': =]+${code}\\b`, "i"));
    expect(report).toMatch(/duration|elapsed|\b\d+(?:\.\d+)?\s*(?:ms|seconds?|s)\b/i);
  },
);

it.each(["deleted", "unavailable"])(
  "keeps recent output and reports an overflow log that is %s without inventing earlier lines",
  suiteTimeout,
  async (storage) => {
    const home = await shellHome();
    const temp = await isolateTempDir();
    if (storage === "unavailable") {
      const file = await writeFileIn(temp, "not-a-directory", "do not overwrite");
      for (const variable of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(variable, file);
    }
    const { command: call, lifecycle, result, startCommand } = await shellSession(home);
    const { command, release } = heldCommand(home.cwd, "missing-log", numberedOutput(2101));

    await withPendingWork(async (track) => {
      const turn = startCommand(track, managed, { command }, storage, release);
      await vi.waitFor(() => expect(lifecycle.inspect(1)?.output).toContain("row-2101"), patient);
      if (storage === "deleted") {
        const files = await logFiles(temp);
        expect(files).toHaveLength(1);
        await rm(files[0]!);
      } else {
        expect(await tempFiles(temp)).toEqual([join(temp, "not-a-directory")]);
      }
      await release();
      await within(turn, "the report with missing output");

      const final = await result(storage);
      expect(final.isError, final.text).toBe(false);
      expect(lifecycle.inspect(1)?.output).toContain("row-2101");
      for (const surface of [JSON.stringify(lifecycle.inspect(1)), textOf(final)]) {
        expect(surface).toMatch(missingOutput);
      }
      const page = await call(output, { task: 1, offset: 1, limit: 1 }, "missing-page");
      expect(textOf(page)).toMatch(missingOutput);
      expect(textOf(page)).not.toContain("row-0001");
      const latest = await call(output, { task: 1, limit: 1 }, "latest");
      expect(latest).toMatchObject({ isError: false, text: expect.stringContaining("row-2101") });
    });
  },
);

it(
  "caps log storage, protects active logs, and evicts the oldest completed log when logging resumes",
  { timeout: 90_000 },
  async () => {
    const home = await shellHome();
    const temp = await isolateTempDir();
    const { close, command: call, lifecycle, result, startCommand } = await shellSession(home);
    const noisy = `${numberedOutput(11_000, 1024)} console.log('end-of-large-output');`;
    const held = Array.from({ length: 10 }, (_, i) => heldCommand(home.cwd, `log-${i}`, noisy, "", 75_000));
    const latest = (task: number) => call(output, { task, offset: 1, limit: 1 }, `page-${task}`);

    await withPendingWork(async (track) => {
      const tasks: number[] = [];
      for (const [i, command] of held.entries()) {
        const id = `log-${i}`;
        const turn = startCommand(
          track,
          managed,
          { command: command.command, background: true, timeout: 75 },
          id,
          async () => {
            await command.release();
            await close();
          },
        );
        const task = expectReceipt(await result(id));
        tasks.push(task);
        await within(turn, `the receipt for ${id}`);
        await vi.waitFor(() => expect(lifecycle.inspect(task)?.output).toContain("end-of-large-output"), patient);
      }
      const sizes = await Promise.all((await logFiles(temp)).map(async (file) => (await stat(file)).size));
      expect(sizes).toHaveLength(10);
      expect(Math.max(...sizes)).toBeLessThanOrEqual(10 * 1024 * 1024);
      expect(sizes.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(100 * 1024 * 1024);
      const full = await call(managed, { command: shellCommand("-e", noisy) }, "full");
      expect(full.isError, full.text).toBe(false);
      const afterFull = await Promise.all((await logFiles(temp)).map(async (file) => (await stat(file)).size));
      expect(afterFull.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(100 * 1024 * 1024);
      expect(lifecycle.inspect(tasks[9]! + 1)?.output).toContain("end-of-large-output");
      expect(textOf(full)).toMatch(missingOutput);
      const gap = await call(output, { task: tasks[9]!, offset: 10_700, limit: 1 }, "gap-between-windows");
      expect(textOf(gap)).toMatch(missingOutput);
      for (const task of tasks) {
        expect(await latest(task)).toMatchObject({ isError: false, text: expect.stringContaining("row-0001") });
      }
      for (const i of [0, 1]) {
        await held[i]!.release();
        expect(await within(lifecycle.wait(tasks[i]!), "the newly completed log")).toMatchObject({
          status: "completed",
        });
      }
      const newTask = tasks[9]! + 2;
      expect(await call(managed, { command: shellCommand("-e", noisy) }, "after-settlement")).toMatchObject({
        isError: false,
      });
      const oldest = await call(output, { task: tasks[0]!, offset: 1, limit: 1 }, "oldest-evicted");
      expect(textOf(oldest)).toMatch(missingOutput);
      expect(textOf(oldest)).not.toContain("row-0001");
      for (const task of [...tasks.slice(1), newTask]) {
        expect(await call(output, { task, offset: 1, limit: 1 }, `retained-${task}`)).toMatchObject({
          isError: false,
          text: expect.stringContaining("row-0001"),
        });
      }
      await Promise.all(held.map(({ release }) => release()));
      await Promise.all(tasks.map((task) => within(lifecycle.wait(task), `the final result of task ${task}`)));
    });
  },
);

it(
  "pages running and settled output by line, reports continuation, and never reruns the command",
  suiteTimeout,
  async () => {
    const home = await shellHome();
    const { command: call, lifecycle, prompt, requests, result, session, startCommand } = await shellSession(home);
    expect(session.getActiveToolNames()).toContain(output);
    expect((await call(output, {}, "missing-task")).isError).toBe(true);
    const { command, release } = heldCommand(
      home.cwd,
      "pages",
      `fs.appendFileSync('starts', 'launch\\n'); ${numberedOutput(120)}`,
      "console.log('late line');",
    );

    await withPendingWork(async (track) => {
      const turn = startCommand(track, managed, { command, background: true }, "pages", release);
      const task = expectReceipt(await result("pages"));
      const final = track(lifecycle.wait(task), release);
      await within(turn, "the detached caller");
      await vi.waitFor(() => expect(lifecycle.inspect(task)?.output).toContain("row-0120"), patient);
      await prompt();
      expect(rowsIn(JSON.stringify(requests.at(-1)))).toEqual([]);
      const early = await call(output, { task, offset: 1, limit: 100 }, "early");
      expect(early.isError, early.text).toBe(false);
      expect(rowsIn(early.text)).toEqual(
        Array.from({ length: 100 }, (_, i) => `row-${String(i + 1).padStart(4, "0")}`),
      );
      const metadata = textOf(early).replace(/row-\d{4}/g, "");
      expect(metadata).toMatch(/running/i);
      expect(metadata).toMatch(new RegExp(`(?:task[^\\d\\n]*|#)${task}\\b`, "i"));
      expect(metadata).toMatch(/\b100\b/);
      expect(metadata).toMatch(/\b120\b/);
      expect(metadata).toMatch(/(?:next|continu)[^\d\n]*101\b/i);
      const next = await call(output, { task, offset: 101, limit: 2 }, "next");
      expect(rowsIn(next.text)).toEqual(["row-0101", "row-0102"]);
      const latest = await call(output, { task, limit: 2 }, "latest-running");
      expect(rowsIn(latest.text)).toEqual(["row-0119", "row-0120"]);
      const defaults = await call(output, { task }, "default-latest");
      expect(rowsIn(defaults.text).at(-1)).toBe("row-0120");
      expect(rowsIn(defaults.text).length).toBeLessThanOrEqual(100);
      for (const invalid of [{ offset: 0 }, { limit: 101 }]) {
        expect((await call(output, { task, ...invalid }, JSON.stringify(invalid))).isError).toBe(true);
      }
      await release();
      expect(await within(final, "the paged command result")).toMatchObject({ status: "completed" });
      const settled = await call(output, { task, limit: 1 }, "latest-settled");
      expect(settled).toMatchObject({ isError: false, text: expect.stringContaining("late line") });
      expect(textOf(settled)).toMatch(/completed/i);
      expect(await readFile(join(home.cwd, "starts"), "utf8")).toBe("launch\n");
    });
  },
);

it(
  "bounds very long output pages, honors output call and result hooks, and does not redact readable local output",
  suiteTimeout,
  async () => {
    const home = await shellHome();
    const secretLike = "api_key=synthetic-test-value";
    const policy: ExtensionFactory = (pi) => {
      pi.on("tool_call", (event) => {
        if (event.toolName !== output) return;
        if (event.input.offset === 2) return { block: true, reason: "Output policy denial" };
        if (event.input.offset === 3) event.input.limit = 1;
      });
      pi.on("tool_result", (event) => {
        if (event.toolName !== output || event.isError || event.toolCallId !== "filtered") return;
        return { content: [{ type: "text", text: "Output replaced by policy" }] };
      });
    };
    const { command: call, lifecycle } = await shellSession(home, { after: [policy] });
    const command = shellCommand(
      "-e",
      `console.log(${JSON.stringify(secretLike)} + 'x'.repeat(16000)); console.log('second'); console.log('third'); console.log('fourth');`,
    );
    expect(await call(managed, { command }, "long-line")).toMatchObject({ isError: false });
    const page = await call(output, { task: 1, offset: 1, limit: 100 }, "long-page");
    expect(page.isError, page.text).toBe(false);
    expect(page.text).toContain(secretLike);
    expect(page.text.length).toBeLessThanOrEqual(8000);
    expect(textOf(page)).toMatch(truncated);
    expect(textOf(page)).not.toContain("x".repeat(8001));
    expect(await call(output, { task: 1, offset: 2 }, "blocked")).toMatchObject({
      isError: true,
      text: expect.stringContaining("Output policy denial"),
    });
    const edited = await call(output, { task: 1, offset: 3, limit: 2 }, "edited");
    expect(edited.text).toContain("third");
    expect(edited.text).not.toContain("fourth");
    expect(await call(output, { task: 1, offset: 1 }, "filtered")).toMatchObject({
      isError: false,
      text: "Output replaced by policy",
    });
    expect(lifecycle.inspect(1)?.output).toContain(secretLike);
  },
);

it("refuses output reads by path, unknown task, other branch, or other session", suiteTimeout, async () => {
  const home = await shellHome();
  const sessionManager = SessionManager.inMemory(home.cwd);
  const owner = await shellSession(home, { sessionManager });
  await owner.prompt();
  const common = sessionManager.getLeafId()!;
  const privateLine = "command-output-origin-only";
  const path = await writeFileIn(home.cwd, "not-command-output", privateLine);
  expect(await owner.command(managed, { command: `printf ${privateLine}` }, "origin")).toMatchObject({
    isError: false,
  });
  const origin = sessionManager.getLeafId()!;
  const readable = () => owner.command(output, { task: 1 }, "origin-page");
  expect(await readable()).toMatchObject({ isError: false, text: expect.stringContaining(privateLine) });

  for (const input of [{ path }, { task: 1, path }, { task: 900 }]) {
    const refused = await owner.command(output, input, JSON.stringify(input));
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).not.toContain(privateLine);
  }
  await owner.session.navigateTree(common);
  const branch = await owner.command(output, { task: 1 }, "other-branch");
  expect(branch.isError).toBe(true);
  expect(textOf(branch)).not.toContain(privateLine);
  await owner.session.navigateTree(origin);
  expect(await owner.command(output, { task: 1 }, "back-to-origin")).toMatchObject({
    isError: false,
    text: expect.stringContaining(privateLine),
  });

  const other = await shellSession(home);
  const outside = await other.command(output, { task: 1 }, "other-session");
  expect(outside.isError).toBe(true);
  expect(textOf(outside)).not.toContain(privateLine);
});
