import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { delegationHome, loadExtension, toolContext } from "./support/delegation.js";
import { answerTo, gate, openPi, openSavedPi, PARENT_REPLY, scout, shownIn, type Pi } from "./support/display.js";
import { scoutHome } from "./support/inspection.js";
import { onPlatform } from "./support/platform.js";

const reclaimCompilerScratch = vi.hoisted(() => vi.fn<() => Promise<{ unverified: number }>>());

vi.mock("../src/runner.js");
vi.mock("../src/windows-scratch.js", () => ({ reclaimCompilerScratch }));

const TASK = "Review auth";
/** Has more digits than a timestamp or an ID, so that none of those can contain it by chance. */
const COUNT = Number.MAX_SAFE_INTEGER;
const countsIn = (text: string) => text.split(String(COUNT)).length - 1;

async function expectDelegationWorks(pi: Pi) {
  await pi.delegate([scout(TASK)]);
  await pi.finish(TASK);
  await pi.parentReplied();
  expect(await shownIn(pi, [answerTo(TASK)])).toEqual([answerTo(TASK)]);
}

/** Starts the extension without a terminal interface and returns what it told the user. */
async function startWithout(mode: "print" | "rpc") {
  const written = { stdout: "", stderr: "" };
  const capture = (channel: keyof typeof written) => (text: unknown) => {
    written[channel] += String(text);
    return true;
  };
  const spies = [
    vi.spyOn(process.stdout, "write").mockImplementation(capture("stdout")),
    vi.spyOn(console, "log").mockImplementation(capture("stdout")),
    vi.spyOn(process.stderr, "write").mockImplementation(capture("stderr")),
    vi.spyOn(console, "error").mockImplementation(capture("stderr")),
    vi.spyOn(console, "warn").mockImplementation(capture("stderr")),
  ];
  onTestFinished(() => spies.forEach((spy) => spy.mockRestore()));
  const notify = vi.fn<(message: string, type?: string) => void>();
  const { cwd } = await delegationHome();
  const ui = { confirm: async () => false, notify };
  const context = { ...toolContext(cwd, { hasUI: mode === "rpc", ui }), mode };
  const extension = await loadExtension();
  await extension.startSession(context);
  await vi.waitFor(() => expect(reclaimCompilerScratch).toHaveBeenCalled());
  await new Promise((resolve) => setImmediate(resolve));
  await extension.shutdown("quit", context);
  return { ...written, notices: notify.mock.calls.map(([message]) => message) };
}

function expectBriefCount(notice: string) {
  expect(notice).toMatch(/^TaskCrew: /);
  expect(countsIn(notice)).toBe(1);
  expect(notice.trim()).not.toMatch(/[\r\n\\/]/);
}

beforeEach(() => {
  reclaimCompilerScratch.mockReset().mockResolvedValue({ unverified: 0 });
});

describe("compiler scratch recovery when Pi starts", { timeout: 20_000 }, () => {
  it("runs once on Windows, and not again on reload, new, resume or fork", async () => {
    onPlatform("win32");
    const { pi, file, sessionManager } = await openSavedPi();
    await expectDelegationWorks(pi);
    expect(reclaimCompilerScratch).toHaveBeenCalledTimes(1);
    const prompt = sessionManager
      .getEntries()
      .find((entry) => entry.type === "message" && entry.message.role === "user")!;

    await pi.runtime.session.reload();
    await pi.runtime.newSession();
    await pi.runtime.switchSession(file);
    await pi.runtime.fork(prompt.id);

    expect(reclaimCompilerScratch).toHaveBeenCalledTimes(1);
  });

  it("runs on Windows but not on Linux or macOS", async () => {
    const { cwd } = await delegationHome();
    const ranOn = [];
    for (const platform of ["linux", "darwin", "win32"] as const) {
      onPlatform(platform);
      reclaimCompilerScratch.mockClear();
      await (await loadExtension()).startSession(toolContext(cwd));
      if (reclaimCompilerScratch.mock.calls.length > 0) ranOn.push(platform);
    }

    expect(ranOn).toEqual(["win32"]);
  });

  it("delays neither startup, the first prompt, the first delegation nor shutdown", async () => {
    onPlatform("win32");
    reclaimCompilerScratch.mockReturnValue(new Promise(() => {}));
    const pi = await openPi(await scoutHome());
    expect(reclaimCompilerScratch).toHaveBeenCalledTimes(1);

    await pi.ask("Hello");
    expect(pi.history()).toContain(PARENT_REPLY);
    await expectDelegationWorks(pi);
    await pi.close();
  });

  it("shows one count in the terminal interface and keeps it out of the session and the model's context", async () => {
    onPlatform("win32");
    reclaimCompilerScratch.mockResolvedValue({ unverified: COUNT });
    const { pi, sessionManager } = await openSavedPi();
    await vi.waitFor(() => expect(countsIn(pi.history())).toBe(1));

    await pi.ask("Hello");

    expect(countsIn(pi.history())).toBe(1);
    expect(countsIn(JSON.stringify(pi.contexts))).toBe(0);
    expect(countsIn(JSON.stringify(sessionManager.getEntries()))).toBe(0);
  });

  it("does not disturb a session that replaced the one it started in", async () => {
    onPlatform("win32");
    const { open, opened } = gate();
    reclaimCompilerScratch.mockReturnValue(opened.then(() => ({ unverified: COUNT })));
    const pi = await openPi(await scoutHome());
    expect(reclaimCompilerScratch).toHaveBeenCalledTimes(1);
    await pi.runtime.newSession();

    open();
    await pi.settle();

    expect(countsIn(pi.history())).toBeLessThanOrEqual(1);
    await expectDelegationWorks(pi);
  });

  it("starts, delegates and shuts down when recovery fails, without showing paths", async () => {
    onPlatform("win32");
    reclaimCompilerScratch.mockRejectedValue(new Error("EPERM: C:\\Users\\someone\\scratch"));
    const pi = await openPi(await scoutHome());
    expect(reclaimCompilerScratch).toHaveBeenCalledTimes(1);

    await expectDelegationWorks(pi);

    expect(pi.history()).not.toContain("someone");
    await pi.close();
  });

  it("notifies an RPC client of one brief count from TaskCrew and writes nothing itself", async () => {
    onPlatform("win32");
    reclaimCompilerScratch.mockResolvedValue({ unverified: COUNT });

    const { notices, stdout, stderr } = await startWithout("rpc");

    expect(notices).toHaveLength(1);
    expectBriefCount(notices[0]!);
    expect({ stdout, stderr }).toEqual({ stdout: "", stderr: "" });
  });

  it("writes one brief count from TaskCrew to stderr, and nothing to stdout, when Pi has no interface", async () => {
    onPlatform("win32");
    reclaimCompilerScratch.mockResolvedValue({ unverified: COUNT });

    const { notices, stdout, stderr } = await startWithout("print");

    expectBriefCount(stderr);
    expect({ notices, stdout }).toEqual({ notices: [], stdout: "" });
  });

  it.each(["rpc", "print"] as const)("says nothing in %s mode when every entry was handled", async (mode) => {
    onPlatform("win32");

    expect(await startWithout(mode)).toEqual({ notices: [], stdout: "", stderr: "" });
  });
});
