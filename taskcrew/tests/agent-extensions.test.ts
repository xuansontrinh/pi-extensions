import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runAgent } from "../src/runner.js";
import { localPi, localReply, messageText, writeSystemPromptExtension } from "./support/local-pi.js";
import { suiteTimeout } from "./support/ownership.js";
import { makeTempDir, writeFileIn } from "./support/temp-dir.js";

const blocked = "The required guard blocked the write.";

afterEach(() => vi.unstubAllEnvs());

describe.each([
  { profile: "blank", instructions: "" },
  { profile: "custom", instructions: "Follow the agent instructions." },
])("required extensions with a $profile profile", ({ instructions }) => {
  it("blocks a real built-in tool call without enabling unlisted user extensions", suiteTimeout, async () => {
    const path = join(await makeTempDir(), "would-be-written.txt");
    const { dir, agentDir, options, requests } = await localPi({
      name: "write",
      arguments: { path, content: "The write tool executed." },
    });
    const guard = await writeFileIn(
      dir,
      "approved/guard.mjs",
      `export default (pi) => {
        pi.on("tool_call", (event, ctx) => {
          if (event.toolName === "write") return { block: true, reason: ${JSON.stringify(blocked)} + " (" + ctx.mode + ")" };
        });
      };`,
    );
    for (const [root, file, marker] of [
      [agentDir, "extensions/unlisted-global.ts", "UNLISTED_GLOBAL_ACTIVE"],
      [dir, ".pi/extensions/unlisted-project.ts", "UNLISTED_PROJECT_ACTIVE"],
    ] as const) {
      await writeSystemPromptExtension(root, file, marker);
    }
    const agent = { ...options.agent, instructions, extensions: [guard] };

    const result = await runAgent({ ...options, agent, resolved: { ...options.resolved, tools: ["write"] } });

    expect.soft(result).toMatchObject({ status: "completed", output: localReply });
    expect(requests).toHaveLength(2);
    expect.soft(messageText(requests[1]!, "tool").join("\n")).toContain(`${blocked} (rpc)`);
    expect.soft(existsSync(path)).toBe(false);
    expect(requests.flatMap((request) => messageText(request, "system")).join("\n")).not.toMatch(
      /UNLISTED_(GLOBAL|PROJECT)_ACTIVE/,
    );
  });

  it.each(["missing", "broken"] as const)(
    "makes no model request when a required extension is %s and names the source",
    suiteTimeout,
    async (failure) => {
      const { dir, options, requests } = await localPi();
      const healthy = await writeFileIn(dir, "healthy.mjs", "export default () => {};");
      const file = `${failure}-required.mjs`;
      const source =
        failure === "missing"
          ? join(dir, file)
          : await writeFileIn(
              dir,
              file,
              'export default () => { throw new Error("Required guard could not initialize"); };',
            );
      const agent = { ...options.agent, instructions, extensions: [healthy, source] };

      const result = await runAgent({ ...options, agent });

      expect.soft(requests).toHaveLength(0);
      expect(result).toMatchObject({ status: "failed", error: expect.stringContaining(file) });
      expect(result.error).not.toMatch(/instruction receiver|instruction handoff/i);
    },
  );
});
