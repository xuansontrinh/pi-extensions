import { spawn, type ChildProcess } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { Writable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { expect, vi } from "vitest";
import { agent } from "./run-agent.js";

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

export async function observeInstructionPipes(
  launchMarker: string,
  scratch: string,
  instructions: string,
  requireBackpressure: boolean,
) {
  const mocked = vi.mocked(spawn);
  const index = mocked.mock.calls.findIndex((call) => launchesPi(call, launchMarker));
  const launch = mocked.mock.results[index];
  expect(launch?.type, "spawn result for the Pi fixture, not a cleanup subprocess").toBe("return");
  const inputs = inputPipes(launch!.value).map(({ pipe }) => pipe);
  const args = piLaunchArgs(mocked.mock.calls[index]!);

  // The file-based launch can exercise the result and cleanup regressions, but cannot exercise a delivery pipe.
  const flags = args.flatMap((arg) => arg.split(/[\s'"]+/));
  if (flags.includes("--append-system-prompt") && !extensionFlags.some((flag) => flags.includes(flag))) {
    const files = (await readdir(scratch, { recursive: true })).filter((path) => basename(path) === "instructions.md");
    if (files.length === 1 && (await readFile(join(scratch, files[0]!), "utf8")).trim() === instructions.trim()) {
      return { inputs, pending: [] };
    }
  }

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
