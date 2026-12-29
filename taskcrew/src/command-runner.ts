import { SHELL_COMMAND_ENV_VAR, type ShellConfig } from "@earendil-works/pi-coding-agent";
import type { createCommandOutput } from "./command-output.js";
import type { TaskExecution } from "./lifecycle.js";
import { commandStartLine } from "./process-ownership.js";
import { runOwnedProcess, withProcessCleanup, type ProcessResources } from "./process-runner.js";
import type { RunResult } from "./runner.js";
import { emptyUsage } from "./types.js";

export const DEFAULT_TIMEOUT_SECONDS = 120;
const STARTUP_MS = 30_000;

export async function runCommand(
  {
    command,
    cwd,
    shell,
    capture,
  }: { command: string; cwd: string; shell: ShellConfig; capture: ReturnType<typeof createCommandOutput> },
  { signal, onStart, onProgress, onExecutionEnd }: TaskExecution,
): Promise<RunResult> {
  const resources: ProcessResources = {};
  let buffered: Promise<void> | undefined;
  let began = performance.now();
  let ended: number | undefined;
  let startupTimedOut = false;
  let startupTimer: NodeJS.Timeout | undefined;
  return withProcessCleanup(
    signal,
    resources,
    async () => {
      const envTransport = shell.commandTransport === "env";
      const outcome = await runOwnedProcess(
        {
          command: shell.shell,
          args: envTransport ? shell.args : [...shell.args, command],
          ...(envTransport && { env: { [SHELL_COMMAND_ENV_VAR]: command } }),
          cwd,
          signal,
          managed: true,
          onFinish() {
            clearTimeout(startupTimer);
          },
          setup(child, marker, { cancel, isStopping }) {
            const started = () => {
              clearTimeout(startupTimer);
              if (isStopping()) return;
              began = performance.now();
              onStart();
            };
            let pending: string | undefined;
            if (resources.launch?.launchFailureCode !== undefined) {
              pending = "";
              startupTimer = setTimeout(() => {
                startupTimedOut = true;
                cancel();
              }, STARTUP_MS);
            } else child.once("spawn", started);
            const streams = [child.stdout, child.stderr];
            const report = () => onProgress({ output: capture.recent(), usage: emptyUsage, tools: [] });
            const collect = (text: string) => {
              if (!text) return;
              const write = () => capture.append(text);
              const waiting = buffered ? buffered.then(write) : write();
              if (!waiting) return report();
              for (const stream of streams) stream.pause();
              const next = waiting.then(() => {
                report();
                if (buffered !== next) return;
                buffered = undefined;
                for (const stream of streams) stream.resume();
              });
              buffered = next;
            };
            child.stdout.setEncoding("utf8").on("data", collect);
            child.stderr.setEncoding("utf8").on("data", (text: string) => {
              if (pending === undefined) return collect(text);
              pending += text;
              const newline = pending.indexOf("\n");
              if (newline === -1 && pending.length < 4096) return;
              const buffered = pending;
              pending = undefined;
              if (newline !== -1 && buffered.slice(0, newline).trimEnd() === commandStartLine(marker)) {
                started();
                collect(buffered.slice(newline + 1));
              } else collect(buffered);
            });
            child.stderr.on("end", () => collect(pending ?? ""));
            child.once("exit", () => {
              ended = performance.now();
            });
            child.once("close", onExecutionEnd);
          },
        },
        resources,
      );
      await buffered;
      capture.complete();
      const output = capture.recent();
      const summary = {
        usage: emptyUsage,
        durationMs: Math.round((ended ?? performance.now()) - began),
        ...(outcome.code !== null &&
          outcome.code !== resources.launch?.launchFailureCode && { exitCode: outcome.code }),
      };
      const partial = { ...summary, ...(output && { partialOutput: output }) };
      const failed = (error: string): RunResult => ({ ...partial, status: "failed", error });
      if (outcome.terminationFailure)
        return failed(
          `Could not confirm that the command's processes stopped; they may still be running: ${outcome.terminationFailure.message}`,
        );
      if (signal.aborted)
        return {
          ...partial,
          status: "cancelled",
          ...(signal.reason?.name === "TimeoutError" && { error: signal.reason.message as string }),
        };
      if (startupTimedOut) return failed("Could not confirm owned command launch within the startup deadline.");
      if (outcome.launchError)
        return failed(`Could not safely launch the command with process ownership: ${outcome.launchError.message}`);
      if (outcome.code === resources.launch?.launchFailureCode)
        return failed("Could not safely launch the command with process ownership.");
      if (outcome.signal) return failed(`Command was terminated by ${outcome.signal}.`);
      if (outcome.code !== 0) return failed(`Command exited with code ${outcome.code}.`);
      return { ...summary, status: "completed", output };
    },
    ({ output, ...result }, error) => ({
      ...result,
      status: "failed",
      ...(output !== undefined && { partialOutput: output }),
      error: result.error ? `${result.error}\n${error}` : error,
    }),
  );
}
