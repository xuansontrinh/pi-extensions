import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { SessionManager, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { runAgent } from "../src/runner.js";
import { ENTER } from "./support/activity.js";
import { writeAgent } from "./support/delegation.js";
import { openPi, type Pi } from "./support/display.js";
import { closeView, openTask, press } from "./support/history-view.js";
import { filesContaining } from "./support/files-containing.js";
import { historyDirOf } from "./support/history.js";
import { KEYS } from "./support/inspection.js";
import { localPi, localReply, messageText, type ModelRequest } from "./support/local-pi.js";
import { writeFileIn } from "./support/temp-dir.js";

vi.mock("../src/runner.js");

const DELEGATE = "Delegate the work.";
const FINDING = "The final finding.";
const CHILD_ONLY = "CHILD-ONLY";
const CHILD_FILE = `${CHILD_ONLY}-notes.md`;
const CHILD_RESULT = `${CHILD_ONLY} result`;

afterEach(() => {
  vi.unstubAllEnvs();
});

const isChild = (request: ModelRequest) => messageText(request, "user").some((text) => text.startsWith("Task: "));

/** The child reads a file before it replies, so its session has activity that its reply does not mention. */
async function scriptedModel(request: ModelRequest) {
  const hasResult = request.messages.at(-1)?.role === "tool";
  if (isChild(request)) return hasResult ? FINDING : { name: "read", arguments: { path: CHILD_FILE } };
  if (hasResult || messageText(request, "user").at(-1) !== DELEGATE) return localReply;
  return { name: "subagent", arguments: { agent: "scout", task: "Review auth" } };
}

/** A terminal parent and its children, which are real Pi processes, send their requests to the same local server. */
async function localParent() {
  const { dir, agentDir, options, requests } = await localPi(scriptedModel);
  await writeAgent(join(agentDir, "agents"), "scout", [`model: ${options.resolved.model}`, "tools: read"]);
  await writeFileIn(dir, CHILD_FILE, CHILD_RESULT);
  const originalScript = process.argv[1]!;
  process.argv[1] = options.pi!.args[0]!;
  onTestFinished(() => void (process.argv[1] = originalScript));
  const { loopback } = JSON.parse(await readFile(join(agentDir, "models.json"), "utf8")).providers;
  const [{ id }] = loopback.models;
  const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const model = { id, name: id, reasoning: false, input: ["text" as const], cost, contextWindow: 1e5, maxTokens: 1e4 };
  const useLoopback: ExtensionFactory = (pi) => pi.registerProvider("loopback", { ...loopback, models: [model] });
  const { runAgent: runForReal } = await vi.importActual<typeof import("../src/runner.js")>("../src/runner.js");

  async function open(sessionManager: SessionManager) {
    const pi = await openPi({ cwd: dir, agentDir }, { sessionManager, extensions: [useLoopback] });
    vi.mocked(runAgent).mockImplementation(runForReal);
    const { session } = pi.runtime;
    await session.setModel(session.modelRuntime.getModel("loopback", id)!);
    return pi;
  }
  return { dir, agentDir, requests, open };
}

/** Goes through the list, the full history, the details of the only call and the instructions. */
async function browse(pi: Pi) {
  await openTask(pi, 1);
  await press(pi, "h", KEYS.up);
  expect(await press(pi, ENTER)).toContain(CHILD_RESULT);
  await press(pi, "p");
  await press(pi, "l", "\t", "f", "f");
  await closeView(pi);
}

it("saving and inspecting child history changes no model request, neither live nor after a resume", async () => {
  const { dir, agentDir, requests, open } = await localParent();

  /** Returns every request of a conversation that goes on after the delegation and once more after a resume. */
  async function converse({ inspected }: { inspected: boolean }) {
    await writeFileIn(
      agentDir,
      "taskcrew/settings.json",
      JSON.stringify({ history: { enabled: inspected }, subagentExecution: "foreground" }),
    );
    const sessionManager = SessionManager.create(dir, join(agentDir, "sessions"));
    const pi = await open(sessionManager);
    await pi.runtime.session.prompt(DELEGATE);
    if (inspected) await browse(pi);
    await pi.ask("Carry on.");
    await pi.close();

    const resumed = await open(SessionManager.open(sessionManager.getSessionFile()!));
    if (inspected) await browse(resumed);
    await resumed.ask("Go on.");
    if (inspected) await browse(resumed);
    await resumed.close();
    return requests.splice(0);
  }

  const expected = await converse({ inspected: false });
  expect(expected.map(isChild)).toEqual([false, true, true, false, false, false]);
  expect(filesContaining(agentDir, CHILD_ONLY)).toEqual([]);

  const actual = await converse({ inspected: true });

  expect(filesContaining(historyDirOf(agentDir), CHILD_RESULT)).toHaveLength(1);
  expect(actual).toEqual(expected);
  const parentRequests = actual.filter((request) => !isChild(request));
  expect(JSON.stringify(parentRequests)).toContain(FINDING);
  expect(JSON.stringify(parentRequests)).not.toContain(CHILD_ONLY);
}, 90_000);
