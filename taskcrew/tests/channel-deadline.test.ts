import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runAgent } from "../src/runner.js";
import { decodedScript } from "./support/cleanup-harness.js";
import { expectUnconfirmedCleanup, partialResult } from "./support/ownership.js";
import { assistantEnd } from "./support/pi-events.js";
import { agent } from "./support/run-agent.js";

const mocks = vi.hoisted(() => ({ spawn: vi.fn(), execFile: vi.fn() }));

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  ...mocks,
}));

// Cleanup that confirms only at the very end of the shared deadline.
vi.mock("../src/process-tree.js", () => ({
  terminateProcessTree: () => new Promise<void>((resolve) => setTimeout(resolve, 7800)),
}));

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe("runAgent cleanup that releases held output channels late", () => {
  it.each([
    ["cancellation", false],
    ["a broken instruction pipe", true],
  ])(
    "after %s, keeps a final record received after child exit and returns the cleanup warning within the shared deadline",
    async (_cause, brokenPipe) => {
      const stdin = new PassThrough();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      mocks.execFile.mockImplementation((_file, _args, _options, callback) => callback(null, { stdout: "" }));
      // The command that holds the channels open keeps the child from closing until they are destroyed.
      const child = Object.assign(new EventEmitter(), {
        pid: 200,
        exitCode: null as number | null,
        signalCode: null,
        stdin,
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        kill: vi.fn(),
      });
      let channelsOpen = 2;
      for (const channel of [child.stdout, child.stderr]) {
        channel.on("close", () => {
          if (--channelsOpen === 0) child.emit("close", 0, null);
        });
      }
      // On Windows the run also starts a PowerShell helper, which must not be handed the child that holds the channels.
      const helper = Object.assign(new EventEmitter(), {
        stdout: new PassThrough(),
        stdin: new PassThrough(),
        kill: vi.fn(),
      });
      mocks.spawn.mockImplementation((_command: string, args: string[]) =>
        decodedScript(args).includes("PiJob") ? helper : child,
      );
      const controller = new AbortController();
      let result: Awaited<ReturnType<typeof runAgent>> | undefined;
      void runAgent({
        agent: brokenPipe ? agent : { ...agent, instructions: "" },
        task: "t",
        resolved: { model: undefined, thinkingLevel: undefined, tools: [] },
        cwd: ".",
        signal: controller.signal,
        pi: { command: "pi", args: [] },
      }).then((value) => (result = value));
      child.emit("spawn");

      if (brokenPipe) {
        stdin.destroy(new Error("write EPIPE"));
        await once(stdin, "error");
      } else controller.abort();
      child.exitCode = 0;
      child.emit("exit", 0, null);
      await vi.advanceTimersByTimeAsync(7_900);
      expect(result).toBeUndefined();
      child.stdout.write(JSON.stringify(assistantEnd(partialResult.partialOutput)));
      await vi.advanceTimersByTimeAsync(100);

      assert(result !== undefined, "runAgent did not return by the cleanup deadline");
      expectUnconfirmedCleanup(result);
      if (brokenPipe) expect(result.error).toMatch(/instruction pipe.*write EPIPE/i);
    },
  );
});
