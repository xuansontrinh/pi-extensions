import { chmod, readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { runOwnedProcess } from "../src/process-runner.js";
import { suiteTimeout } from "./support/ownership.js";
import { agentEnd, assistantEnd, jsonl, settled } from "./support/pi-events.js";
import { runToEnd } from "./support/run-agent.js";
import { makeTempDir, writeFileIn } from "./support/temp-dir.js";

it.skipIf(process.platform === "win32").each(["missing", "empty"])(
  "refuses managed launch when the Unix process listing is %s without preventing crew runs",
  suiteTimeout,
  async (listing) => {
    const cwd = await makeTempDir();
    const bin = await makeTempDir();
    if (listing === "empty") await chmod(await writeFileIn(bin, "ps", "#!/bin/sh\nexit 0\n"), 0o755);
    vi.stubEnv("PATH", bin);
    onTestFinished(() => void vi.unstubAllEnvs());

    const outcome = await runOwnedProcess(
      {
        cwd,
        command: process.execPath,
        args: ["-e", "require('node:fs').writeFileSync('started', '')"],
        managed: true,
        setup() {},
      },
      {},
    );
    expect(outcome).toMatchObject({ launchError: { message: expect.stringMatching(/\bps\b/) } });
    await expect(readFile(join(cwd, "started"))).rejects.toMatchObject({ code: "ENOENT" });

    const reply = "The crew run can still reply";
    await expect(runToEnd([{ stdout: jsonl(assistantEnd(reply), agentEnd(), settled()) }])).resolves.toMatchObject({
      status: "completed",
      output: reply,
    });
  },
);
