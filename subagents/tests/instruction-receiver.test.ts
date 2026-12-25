import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, realpath } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import { Writable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, expect, it, vi } from "vitest";
import { INSTRUCTION_FRAME } from "../src/instruction-pipe.js";
import { RUN_MARKER_VARIABLE } from "../src/process-ownership.js";
import { runAgent } from "../src/runner.js";
import { filesContaining } from "./support/files-containing.js";
import { extensionFlags, inputPipes, launchesPi } from "./support/instruction-pipes.js";
import { isolateTempDir } from "./support/isolated-run.js";
import { localPi, localReply, messageText, writeSystemPromptExtension } from "./support/local-pi.js";
import { CANCEL_LIMIT_MS, suiteTimeout } from "./support/ownership.js";
import { writeFileIn } from "./support/temp-dir.js";

interface Invocation {
  runId: string;
  args: string[];
  instructionFiles: string[];
  appendFiles: string[];
}

vi.mock("node:child_process", { spy: true });

afterEach(() => {
  vi.unstubAllEnvs();
  vi.mocked(spawn).mockReset();
});

async function userExtensionCanaries(dir: string, agentDir: string) {
  const locations = [
    [agentDir, "extensions/user.ts", "global-extension-loaded"],
    [dir, ".pi/extensions/project.ts", "project-extension-loaded"],
  ] as const;
  return Promise.all(
    locations.map(async ([root, file, name]) => {
      const marker = join(dir, name);
      await writeFileIn(
        root,
        file,
        `import { writeFileSync } from "node:fs";
export default () => writeFileSync(${JSON.stringify(marker)}, "loaded");`,
      );
      return marker;
    }),
  );
}

type RecordChange = { id: string } | { instructions: string };

function alterInput(child: ChildProcess, change: "incomplete" | RecordChange) {
  return inputPipes(child).map(({ fd, pipe }) => {
    const delivery = { supplied: 0, prefixFlushed: false, record: undefined as unknown };
    // The parent can finish writing normally; the unmodified Pi receiver sees one byte followed by EOF, or a changed
    // record on a pipe left open, so that wrongly accepting it would lead to a model request.
    const input = new Writable({
      write(chunk: Buffer, _encoding, done) {
        const first = delivery.supplied === 0;
        delivery.supplied += chunk.length;
        if (change !== "incomplete") {
          if (first) delivery.record = { ...JSON.parse(chunk.toString("utf8")), ...change };
          pipe.write(first ? `${JSON.stringify(delivery.record)}\n` : chunk, done);
          return;
        }
        if (!first || chunk.length === 0) return done();
        pipe.end(chunk.subarray(0, 1), () => {
          delivery.prefixFlushed = pipe.writableFinished;
          done();
        });
      },
      destroy(error, done) {
        pipe.destroy();
        done(error);
      },
    });
    pipe.on("error", (error) => input.destroy(error));
    child.stdio[fd] = input;
    if (fd === 0) child.stdin = input;
    return delivery;
  });
}

async function runWithLaunchProbe(
  { dir, options }: Awaited<ReturnType<typeof localPi>>,
  receiver: "unmodified" | "removed" | "broken" | "incomplete" | "prompt-fails" | RecordChange,
) {
  const scratch = await isolateTempDir();
  const brokenReceiver = await writeFileIn(
    dir,
    "broken-receiver.ts",
    'export default () => { throw new Error("Deliberately broken instruction receiver"); };',
  );
  const failingPrompt = fileURLToPath(new URL("./fixtures/failing-system-prompt.mjs", import.meta.url));
  const observation = join(dir, "launch.json");
  const probe = await writeFileIn(
    dir,
    "observe-pi-launch.mjs",
    `import { existsSync, writeFileSync } from "node:fs";
import { filesContaining } from ${JSON.stringify(new URL("./support/files-containing.ts", import.meta.url).href)};
const args = process.argv.slice(2);
const instructionFiles = filesContaining(${JSON.stringify(scratch)}, ${JSON.stringify(options.agent.instructions)});
const appendFiles = args.filter((arg, index) => args[index - 1] === "--append-system-prompt" && arg && existsSync(arg));
writeFileSync(${JSON.stringify(observation)}, JSON.stringify({ runId: process.env.${RUN_MARKER_VARIABLE}, args, instructionFiles, appendFiles }));
const index = args.findIndex((arg) => ${JSON.stringify(extensionFlags)}.includes(arg));
if (index !== -1) {
  if (${JSON.stringify(receiver)} === "removed") process.argv.splice(index + 2, 2);
  if (${JSON.stringify(receiver)} === "broken") process.argv[index + 3] = ${JSON.stringify(brokenReceiver)};
  if (${JSON.stringify(receiver)} === "prompt-fails") process.argv[index + 3] = ${JSON.stringify(failingPrompt)};
}`,
  );
  const probeUrl = pathToFileURL(probe).href;
  const deliveries: ReturnType<typeof alterInput> = [];
  if (receiver === "incomplete" || typeof receiver === "object") {
    const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
    vi.mocked(spawn).mockImplementation((...args: Parameters<typeof spawn>) => {
      const child = actual.spawn(...args);
      if (launchesPi(args, probeUrl)) deliveries.push(...alterInput(child, receiver));
      return child;
    });
  }
  const pi = { command: process.execPath, args: ["--import", probeUrl, ...options.pi!.args] };
  const result = await runAgent({ ...options, pi });
  const invocation = JSON.parse(await readFile(observation, "utf8")) as Invocation;
  return { invocation, result, deliveries, remainingFiles: filesContaining(scratch, options.agent.instructions) };
}

it("discovers both user extension canaries when extensions are enabled", suiteTimeout, async () => {
  const { dir, agentDir, options } = await localPi();
  const canaries = await userExtensionCanaries(dir, agentDir);
  const { command, args } = options.pi!;

  const printing = promisify(execFile)(
    command,
    [...args, "--print", "--no-session", "--model", options.resolved.model!, options.task],
    { cwd: dir, timeout: 15_000 },
  );
  printing.child.stdin?.end();
  const { stdout } = await printing;

  expect(stdout).toContain(localReply);
  for (const canary of canaries) expect(existsSync(canary), canary).toBe(true);
});

it("runs with no instruction file and explicitly loads only the bundled receiver", suiteTimeout, async () => {
  const local = await localPi();
  const canaries = await userExtensionCanaries(local.dir, local.agentDir);
  const { invocation, result } = await runWithLaunchProbe(local, "unmodified");

  expect(result).toMatchObject({ status: "completed", output: localReply });
  expect.soft(invocation.instructionFiles, "temporary files containing private instructions at Pi startup").toEqual([]);
  expect.soft(invocation.appendFiles, "files passed as system-prompt addenda").toEqual([]);
  for (const canary of canaries) expect.soft(existsSync(canary), canary).toBe(false);
  expect(invocation.args.some((arg) => ["--no-extensions", "-ne"].includes(arg))).toBe(true);
  const extensions = invocation.args.flatMap((arg, index) =>
    extensionFlags.includes(arg) ? [invocation.args[index + 1]!] : [],
  );
  expect(extensions).toHaveLength(1);
  expect(isAbsolute(extensions[0]!)).toBe(true);
  const bundleDir = await realpath(fileURLToPath(new URL("../", import.meta.url)));
  expect(relative(bundleDir, await realpath(extensions[0]!))).toMatch(/^src[\\/]instruction-receiver\.[cm]?[jt]s$/);
});

it("preserves agent instructions when a required extension chains the system prompt", suiteTimeout, async () => {
  const { dir, options, requests } = await localPi();
  const marker = "Guidance from the required extension.";
  const source = await writeSystemPromptExtension(dir, "prompt.ts", marker);
  const agent = { ...options.agent, extensions: [source] };

  expect(await runAgent({ ...options, agent })).toMatchObject({ status: "completed", output: localReply });

  expect(requests).toHaveLength(1);
  const prompt = messageText(requests[0]!, "system").join("\n");
  expect.soft(prompt).toContain(agent.instructions);
  expect(prompt).toContain(marker);
});

it("ends the RPC child when a required extension handles the task without a reply", suiteTimeout, async () => {
  const { dir, options, requests } = await localPi();
  const source = await writeFileIn(
    dir,
    "handle-task.ts",
    'export default (pi) => pi.on("input", () => ({ action: "handled" }));',
  );
  const agent = { ...options.agent, extensions: [source] };
  const signal = AbortSignal.timeout(CANCEL_LIMIT_MS);

  const result = await runAgent({ ...options, agent, signal });

  expect(requests).toHaveLength(0);
  expect(signal.aborted).toBe(false);
  expect(result).toMatchObject({ status: "failed", error: expect.stringMatching(/handled.*without.*reply/i) });
  expect(result.error).toContain(agent.name);
});

it.each([
  ["the receiver is removed", "removed"],
  ["the receiver throws", "broken"],
  ["the working receiver gets incomplete input", "incomplete"],
  ["system prompt installation throws after acknowledgment", "prompt-fails"],
  ["a complete record names another run", { id: "another-run" }],
  ["a complete record has empty instructions", { instructions: "" }],
  ["a complete record has whitespace-only instructions", { instructions: " \n\t " }],
] as const)("fails before any model request when %s", suiteTimeout, async (_scenario, receiver) => {
  const local = await localPi();
  const { invocation, result, deliveries, remainingFiles } = await runWithLaunchProbe(local, receiver);

  expect.soft(local.requests, "model requests without confirmed system instructions").toHaveLength(0);
  expect
    .soft(
      invocation.args.some((arg) => extensionFlags.includes(arg)),
      "explicit receiver launch was exercised",
    )
    .toBe(true);
  if (receiver === "incomplete") {
    expect
      .soft(
        deliveries.some(({ supplied, prefixFlushed }) => supplied > 1 && prefixFlushed),
        "closed the receiver pipe after flushing only one byte",
      )
      .toBe(true);
  }
  if (typeof receiver === "object") {
    const valid = {
      type: INSTRUCTION_FRAME,
      id: invocation.runId,
      instructions: local.options.agent.instructions,
    };
    expect.soft(deliveries.map(({ record }) => record)).toEqual([{ ...valid, ...receiver }]);
  }
  if (receiver === "prompt-fails") {
    expect
      .soft(existsSync(join(local.dir, "system-prompt-failed")), "the prompt hook attempted installation")
      .toBe(true);
  }
  expect.soft(result).toMatchObject({
    status: "failed",
    error: expect.stringMatching(
      receiver === "prompt-fails"
        ? /(?:install|apply|append|set).*system (?:prompt|instructions)|system (?:prompt|instructions).*(?:unavailable|failed)/i
        : /system instructions|instruction (?:receiver|handoff|delivery)|(?:deliver|receive|confirm).*instructions/i,
    ),
  });
  expect.soft(invocation).toMatchObject({ instructionFiles: [], appendFiles: [] });
  expect.soft(remainingFiles, "temporary files containing private instructions after the failure").toEqual([]);
});
