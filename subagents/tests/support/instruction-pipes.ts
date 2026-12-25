import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Writable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { expect, vi } from "vitest";
import type { RunResult } from "../../src/runner.js";
import { CANCEL_LIMIT_MS, partialResult } from "./ownership.js";
import { assistantEnd, jsonl } from "./pi-events.js";
import { agent, startUntilReady } from "./run-agent.js";
import { standInPi } from "./stand-in-pi.js";

// Larger than an unread OS pipe so exiting or cancelling can interrupt a pending delivery.
export const backpressuredAgent = { ...agent, instructions: "Dummy private instructions.\n".repeat(128 * 1024) };
export const extensionFlags = ["--extension", "-e"];

function piLaunchArgs([, args, options]: Parameters<typeof spawn>): readonly string[] {
  if (!Array.isArray(args)) return [];
  const commandLine = options?.env?.["PI_SUBAGENTS_COMMAND_LINE"];
  return commandLine === undefined ? args : [commandLine];
}

export function launchesPi(call: Parameters<typeof spawn>, marker: string): boolean {
  return piLaunchArgs(call).some((arg) => arg.includes(marker));
}

export function inputPipes(child: ChildProcess): { fd: number; pipe: Writable }[] {
  return child.stdio.flatMap((pipe, fd) => (fd !== 1 && fd !== 2 && pipe instanceof Writable ? [{ fd, pipe }] : []));
}

export async function observeInstructionPipes(launchMarker: string, requireBackpressure: boolean) {
  const mocked = vi.mocked(spawn);
  const index = mocked.mock.calls.findIndex((call) => launchesPi(call, launchMarker));
  const launch = mocked.mock.results[index];
  expect(launch?.type, "spawn result for the Pi fixture, not a cleanup subprocess").toBe("return");
  const inputs = inputPipes(launch!.value).map(({ pipe }) => pipe);
  expect(inputs.length, "writable input pipes on the Pi fixture launch").toBeGreaterThan(0);
  const pending = requireBackpressure
    ? await vi.waitFor(
        async () => {
          const queued = inputs.filter((pipe) => pipe.writableLength > 0);
          await sleep(25);
          const blocked = queued.filter((pipe) => pipe.writableLength > 0);
          expect(blocked.length, "instruction writes blocked on the unread pipe").toBeGreaterThan(0);
          return blocked;
        },
        { timeout: 5_000 },
      )
    : [];
  return { inputs, pending };
}

export function expectInputPipesReleased({ inputs, pending }: Awaited<ReturnType<typeof observeInstructionPipes>>) {
  for (const pipe of inputs) expect(pipe.destroyed).toBe(true);
  for (const pipe of pending)
    expect(pipe.writableFinished, "blocked writes must not finish after the peer stops").toBe(false);
}

const childDiagnostic = "Pi stopped reading its input.";

/** Starts a run whose child, once `breakPipe` is called, closes its input during the named write and stays alive. */
export async function startBreakablePipe(write: "instructions" | "task prompt") {
  const standIn = await standInPi([
    { stdout: jsonl(assistantEnd(partialResult.partialOutput)) },
    { stderr: `${childDiagnostic}\n` },
    ...(write === "task prompt" ? [{ acknowledge: true } as const] : []),
    { ready: true },
    { closeInputAfter: "release" },
    { hang: true },
  ]);
  const { running } = await startUntilReady(
    standIn,
    write === "instructions" ? { agent: backpressuredAgent } : { task: backpressuredAgent.instructions },
  );
  const delivery = await observeInstructionPipes(standIn.dir, true);

  async function breakPipe() {
    const broken = once(delivery.pending[0]!, "error", { signal: AbortSignal.timeout(5_000) });
    await writeFile(join(standIn.dir, "release"), "");
    const [pipeError] = (await broken) as [Error];
    const brokenAt = performance.now();
    const result = await Promise.race([running, sleep(CANCEL_LIMIT_MS, undefined, { ref: false })]);
    const elapsedMs = performance.now() - brokenAt;
    assert(result, `runAgent was still pending ${CANCEL_LIMIT_MS} ms after the pipe error "${pipeError.message}"`);
    return { result, pipeError, elapsedMs };
  }

  return { standIn, delivery, breakPipe };
}

export function expectPipeFailure(result: RunResult, pipeError: Error) {
  expect(result).toMatchObject({ status: "failed", ...partialResult });
  expect(result.output).toBeUndefined();
  expect(result.error).toMatch(/instruction pipe/i);
  expect(result.error).toContain(pipeError.message);
  expect(result.error).toContain(childDiagnostic);
  expect(result.error).not.toMatch(/terminated by signal/i);
}
