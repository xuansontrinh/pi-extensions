import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readdirSync, readFileSync } from "node:fs";
import { chmod, readdir, rename, stat, writeFile } from "node:fs/promises";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { join, sep } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { expect, onTestFinished, vi } from "vitest";
import { cleanupHistory } from "../../src/history-cleanup.js";
import { createHistoryStore } from "../../src/history.js";
import { errorCode, powershellPath } from "../../src/process-ownership.js";
import { textOf, writeAgent, type ToolResult } from "./delegation.js";
import { patient } from "./inspection.js";
import { localPi, localReply, messageText, type ModelRequest } from "./local-pi.js";
import { expectGone, stopOnFinish } from "./processes.js";
import { writeSettings } from "./settings.js";
import { writeFileIn } from "./temp-dir.js";

const extensionFile = join(import.meta.dirname, "..", "..", "index.ts");
export const DAY_MS = 24 * 60 * 60 * 1000;
/** A call stays open while its test waits for other things, each for up to `patient`. */
const SETTLE_LIMIT = { timeout: 3 * patient.timeout };

/**
 * Preloaded into Pi and, by inheritance, its children: lets none run that the test does not own, and moves their clock
 * by the file's offset.
 */
const childPreload = (offsetFile: string) => `import { once } from "node:events";
import { readFileSync } from "node:fs";
import { connect } from "node:net";
const owner = connect({ host: "127.0.0.1", port: Number(process.env.OWNER_PORT), allowHalfOpen: true });
for (const event of ["end", "error"]) owner.on(event, () => process.kill(process.pid, "SIGKILL"));
await once(owner, "connect");
owner.write(process.env.OWNER_KEY + " " + process.pid + "\\n");
owner.resume();
owner.unref();
const RealDate = Date;
const now = () => RealDate.now() + Number(readFileSync(${JSON.stringify(offsetFile)}, "utf8"));
globalThis.Date = new Proxy(RealDate, {
  apply: () => new RealDate(now()).toString(),
  construct: (target, args, newTarget) => Reflect.construct(target, args.length ? args : [now()], newTarget),
  get: (target, key, receiver) => (key === "now" ? now : Reflect.get(target, key, receiver)),
});
`;

/** Its children run in RPC mode, because it has instructions. */
export const RPC_AGENT = "briefed";
/** Its children run in JSON mode, because it has no instructions. */
export const JSON_AGENT = "plain";

export const replyTo = (task: string) => `Reply to ${task}`;

/** The directory that the extension keeps to itself in Pi's agent directory. */
export const ownDirOf = (agentDir: string) => join(agentDir, "taskcrew");
export const historyDirOf = (agentDir: string) => join(ownDirOf(agentDir), "history");
export const settingsOf = (agentDir: string) => join(ownDirOf(agentDir), "settings.json");
export const recordOf = (sessionFile: string) => sessionFile.replace(/\.jsonl$/, ".record");

const run = promisify(execFile);
const windows = process.platform === "win32";

/**
 * Prints each path that someone besides this user, SYSTEM and Administrators may open. The other two trusted
 * identifiers stand for the owner. It avoids Get-Acl, whose module can fail to load in a PowerShell started from pwsh.
 */
const LIST_EXPOSED = `
$ErrorActionPreference = 'Stop'
$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$trusted = @($user, 'S-1-5-18', 'S-1-5-32-544', 'S-1-3-0', 'S-1-3-4')
foreach ($path in $env:CHECKED_PATHS.Split('|')) {
  if ([System.IO.Directory]::Exists($path)) { $acl = [System.IO.DirectoryInfo]::new($path).GetAccessControl() }
  else { $acl = [System.IO.FileInfo]::new($path).GetAccessControl() }
  foreach ($rule in $acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])) {
    if ($rule.AccessControlType -eq 'Allow' -and $trusted -notcontains $rule.IdentityReference.Value) { $path; break }
  }
}`;

/** Lets every user of the system open the directory and, on Windows, what is or will be in it. */
export async function openToEveryone(dir: string): Promise<void> {
  if (windows) await run("icacls.exe", [dir, "/grant", "*S-1-5-32-545:(OI)(CI)F"]);
  else await chmod(dir, 0o777);
}

/** Leaves other users no access to the settings, now or on Windows by inheritance once their directory is opened. */
export async function closeSettings(agentDir: string): Promise<void> {
  const file = settingsOf(agentDir);
  if (!windows) return chmod(file, 0o600);
  // The first call turns what the file inherits into its own rules, which the second can remove.
  await run("icacls.exe", [file, "/inheritance:d"]);
  await run("icacls.exe", [file, "/remove:g", "*S-1-5-32-545"]);
}

/** What other users can open of the directory. Only on Windows can they open its contents when it is closed to them. */
export async function exposedIn(dir: string): Promise<string[]> {
  if (!windows) return ((await stat(dir)).mode & 0o077) === 0 ? [] : [dir];
  const paths = [dir, ...(await readdir(dir, { recursive: true })).map((name) => join(dir, name))];
  const { stdout } = await run(powershellPath(), ["-NoProfile", "-NonInteractive", "-Command", LIST_EXPOSED], {
    env: { ...process.env, CHECKED_PATHS: paths.join("|") },
  });
  return stdout.split(/\r?\n/).filter(Boolean);
}

const promptOf = (request: ModelRequest) => messageText(request, "user").at(-1) ?? "";
const taskOf = (request: ModelRequest) => /^Task: (.*)$/s.exec(promptOf(request))?.[1];

/** Starts a session in the store and writes to its file as a child Pi does. Only `complete` ends it. */
export async function writtenSession(agentDir: string) {
  const warnings: string[] = [];
  const store = createHistoryStore({ agentDir, onWarning: (message: string) => void warnings.push(message) });
  const session = await store.startSession();
  if (!session) throw new Error(`The store started no session: ${warnings.join(" ")}`);
  const child = SessionManager.open(session.file);
  child.appendMessage({ role: "user", content: "Task: Review the diff", timestamp: Date.now() });
  return session;
}

/** Removes the history that expired after 3 days, and returns the warnings. */
export async function warningsOfCleanup(agentDir: string): Promise<string[]> {
  const warnings: string[] = [];
  await cleanupHistory({ agentDir, retentionDays: 3, onWarning: (message) => void warnings.push(message) });
  return warnings;
}

/** Only root can give a file or directory away, so this user becomes another one instead. */
export const becomeOtherUser = () => vi.spyOn(process, "getuid").mockReturnValue(process.getuid!() + 1);

/**
 * Owns the processes that connect to it until the test finishes. Each one ends itself when its connection ends, so
 * stopping them ends no process by its pid, which another one could have by then. Tests may signal the pids it reports,
 * so it takes them only from complete lines with the key that its own processes inherit.
 */
async function processOwner() {
  const key = randomUUID();
  const connected = new Map<Socket, number | undefined>();
  const exits: Promise<void>[] = [];
  /** An ending process closes its connection shortly before it has exited, and can hold its directory until then. */
  async function exitOf(socket: Socket) {
    await new Promise((resolve) => socket.once("close", resolve));
    const pid = connected.get(socket);
    if (pid !== undefined) await expectGone(pid);
    connected.delete(socket);
  }
  const server = createServer((socket) => {
    connected.set(socket, undefined);
    exits.push(exitOf(socket));
    // A connection that never identifies itself could otherwise keep `stop` waiting.
    socket.setTimeout(5000, () => socket.destroy());
    let received = "";
    socket.setEncoding("utf8").on("data", (chunk) => {
      received += chunk;
      if (!received.includes("\n")) return;
      const [, sentKey, pid] = /^(\S+) ([1-9]\d*)\n$/.exec(received) ?? [];
      if (sentKey !== key) {
        socket.destroy();
        return;
      }
      socket.setTimeout(0);
      connected.set(socket, Number(pid));
    });
    // A killed process can reset its connection, which then closes all the same.
    socket.on("error", () => undefined);
  });
  async function stop() {
    for (const socket of connected.keys()) socket.end();
    await Promise.all(exits);
  }
  onTestFinished(async () => {
    server.close();
    await stop();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    env: { OWNER_PORT: String((server.address() as AddressInfo).port), OWNER_KEY: key },
    /** The pids of the identified processes that have not exited. */
    running: () => [...new Set(connected.values())].filter((pid) => pid !== undefined),
    stop,
  };
}

type CrewAssignment = { agent: string; task: string };

interface RpcRecord {
  type: string;
  id?: string;
  method?: string;
  message?: string;
  notifyType?: string;
  result?: ToolResult;
  isError?: boolean;
}

/** An agent directory with two agents, whose Pi processes all talk to one scripted model. */
export async function historyHome(settings?: Record<string, unknown>) {
  const holds = new Map<string, Promise<void>>();
  const { dir, agentDir, options, requests } = await localPi(async (request) => {
    const task = taskOf(request);
    if (task !== undefined) {
      await holds.get(task);
      return replyTo(task);
    }
    const prompt = promptOf(request);
    if (
      request.messages.at(-1)?.role === "tool" ||
      /^TaskCrew (background acknowledgement:|automated background completion\.)/.test(prompt)
    )
      return localReply;
    // The parent's prompt is the call that its model makes.
    return { name: "subagent", arguments: JSON.parse(prompt) };
  });
  const model = `model: ${options.resolved.model}`;
  await writeAgent(join(agentDir, "agents"), RPC_AGENT, [model]);
  const withoutInstructions = ["---", `name: ${JSON_AGENT}`, "description: Has no instructions", model, "---", ""];
  await writeFileIn(agentDir, `agents/${JSON_AGENT}.md`, withoutInstructions.join("\n"));
  const configure = (changed: Record<string, unknown>) =>
    writeSettings(agentDir, { subagentExecution: "foreground", ...changed });
  if (settings) await configure(settings);

  const clockFile = await writeFileIn(dir, "clock-offset", "0");
  const preload = pathToFileURL(await writeFileIn(dir, "preload.mjs", childPreload(clockFile))).href;
  const parentSessions = join(agentDir, "sessions");

  /** Starts a separate Pi with the extension, and returns once its startup handlers have finished. */
  async function openParent() {
    const { command, args } = options.pi!;
    const isolation = ["--no-extensions", "--no-mcp", "--no-skills", "--no-prompt-templates"];
    const owner = await processOwner();
    const child = spawn(
      command,
      [...args, "--mode", "rpc", ...isolation, "--extension", extensionFile, "--model", options.resolved.model!],
      {
        cwd: dir,
        env: { ...process.env, NODE_OPTIONS: `--import ${preload}`, ...owner.env },
        stdio: ["pipe", "pipe", "inherit"],
      },
    );
    stopOnFinish(child);
    const records: RpcRecord[] = [];
    createInterface({ input: child.stdout }).on("line", (line) => records.push(JSON.parse(line) as RpcRecord));
    const recorded = (isWanted: (record: RpcRecord) => boolean) =>
      vi.waitFor(() => {
        const record = records.find(isWanted);
        if (!record) throw new Error("Pi has not sent the expected record.");
        return record;
      }, SETTLE_LIMIT);
    /** The end of its input makes Pi stop its children and exit. */
    async function close() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = once(child, "exit");
      child.stdin.end();
      await exited;
    }
    onTestFinished(close);
    /** Ends Pi without any of its cleanup, and returns the children that it left. */
    async function kill() {
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      await exited;
      return { running: () => owner.running().filter((pid) => pid !== child.pid), stop: owner.stop };
    }
    const send = (command: object) => child.stdin.write(`${JSON.stringify(command)}\n`);
    send({ type: "get_state", id: "started" });
    await recorded(({ id }) => id === "started");

    async function callAndSettle(call: object) {
      send({ type: "prompt", message: JSON.stringify(call) });
      await recorded(({ type }) => type === "agent_settled");
      const { result, isError = false } = await recorded(({ type }) => type === "tool_execution_end");
      return { text: textOf(result!), isError };
    }
    return {
      close,
      kill,
      notices: () => records.filter(({ method }) => method === "notify"),
      /** Lets the parent model make one call, and returns what it gets back. */
      delegate(call: object) {
        const result = callAndSettle(call);
        // A test that fails while the call is open never awaits it.
        result.catch(() => undefined);
        return result;
      },
    };
  }

  return {
    cwd: dir,
    agentDir,
    options,
    parentSessions,
    configure,
    openParent,

    /** Runs a new persistent parent for one call. */
    async delegateOnce(call: object) {
      const parent = await openParent();
      const firstRequest = requests.length;
      const result = await parent.delegate(call);
      const completion =
        !result.isError && result.text.startsWith('{"background":true,')
          ? await vi.waitFor(() => {
              const notice = requests
                .slice(firstRequest)
                .map(promptOf)
                .find((text) => text.includes("TaskCrew automated background completion."));
              expect(notice).toBeDefined();
              return notice!;
            }, SETTLE_LIMIT)
          : undefined;
      await parent.close();
      return { ...result, completion, notices: parent.notices() };
    },

    async delegateBackgroundOnce(call: CrewAssignment | { tasks: CrewAssignment[] }) {
      const { text, isError, completion, notices } = await this.delegateOnce(call);
      expect({ receipt: JSON.parse(text), isError }).toMatchObject({ receipt: { background: true }, isError: false });
      for (const { task } of "tasks" in call ? call.tasks : [call]) expect(completion).toContain(replyTo(task));
      return notices;
    },

    async restart() {
      const parent = await openParent();
      await parent.close();
    },

    /** The model does not answer the task until the returned function is called. */
    hold(task: string): () => void {
      let release!: () => void;
      holds.set(task, new Promise((resolve) => (release = resolve)));
      onTestFinished(release);
      return release;
    },

    childRequests: (task: string) => requests.filter((request) => taskOf(request) === task),

    /** The native sessions that the extension saved anywhere in the agent directory. */
    childSessions: () =>
      readdirSync(agentDir, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl"))
        .map((entry) => join(entry.parentPath, entry.name))
        .filter((file) => !file.startsWith(parentSessions + sep) && readFileSync(file, "utf8").includes("Task: "))
        .map((file) => ({ file, session: SessionManager.open(file) })),

    async childSessionOf(task: string) {
      return vi.waitFor(() => {
        const saved = this.childSessions().filter(({ file }) => readFileSync(file, "utf8").includes(`Task: ${task}`));
        expect(saved, `saved sessions of ${task}`).toHaveLength(1);
        return saved[0]!.file;
      }, patient);
    },

    async setDay(day: number) {
      // A process that reads the clock must never see a half-written offset.
      const next = `${clockFile}.next`;
      await writeFile(next, String(day * DAY_MS));
      for (let retries = 50; ; retries--) {
        try {
          await rename(next, clockFile);
          return;
        } catch (error) {
          const code = errorCode(error);
          if (retries === 0 || (code !== "EPERM" && code !== "EBUSY")) throw error;
          await sleep(20);
        }
      }
    },
  };
}
