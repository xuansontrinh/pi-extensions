import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { suiteTimeout } from "./support/ownership.js";
import { patient } from "./support/readiness.js";
import { shellHome, shellSession } from "./support/shell-session.js";
import { withPendingWork } from "./support/temp-dir.js";

it.skipIf(process.platform === "win32").each([60, 110])(
  "shows the final command and directory without interpreting their controls at %i columns",
  suiteTimeout,
  async (columns) => {
    const home = await shellHome({ commands: { permission: "ask" } });
    const cwd = join(home.cwd, "work\rdir");
    await mkdir(cwd);
    const value = "\x1b[8mhidden\x1b[28m\t\u009b";
    const edit: ExtensionFactory = (pi) => {
      pi.on("tool_call", ({ toolName, input }) => {
        if (toolName === "taskcrew_command") input.command = `printf '%s' '${value}' > approved`;
      });
    };
    const pi = await shellSession({ ...home, cwd }, { after: [edit] });
    pi.resize({ columns, rows: 30 });

    await withPendingWork(async (track) => {
      const turn = pi.startCommand(track, "taskcrew_command", { command: "printf original" }, "escaped", () => {});
      await vi.waitFor(() => expect(pi.screen()).toContain("Run managed command?"), patient);
      expect(pi.screen()).toContain("Working directory (escaped):");
      expect(pi.screen()).toContain(String.raw`work\rdir`);
      expect(pi.screen()).toContain("Command (escaped):");
      expect(pi.screen()).toContain(String.raw`\u001b[8mhidden\u001b[28m\t\u009b`);
      expect(pi.written()).not.toContain("\x1b[8m");
      pi.press("\r");
      await turn;
    });

    expect(await pi.result("escaped")).toMatchObject({ isError: false });
    await expect(readFile(join(cwd, "approved"), "utf8")).resolves.toBe(value);
  },
);
