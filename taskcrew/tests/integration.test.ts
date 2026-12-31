import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  delegationHome,
  globalAgentsDir,
  textOf,
  toolContext,
  writeAgent,
  type ToolResult,
} from "./support/delegation.js";
import { rowsOf } from "./support/display.js";
import { liveChildren, loadFromPi, patient, reviewTasks, runningReviews, scoutSession } from "./support/inspection.js";
import { withUnreadable } from "./support/outcomes.js";

const extensionRoot = join(import.meta.dirname, "..");
const WORKFLOW_REPLY =
  '{"verdict":"changes-requested","next":"build","findings":[{"severity":"high","note":"Missing test"}]}\n';

describe("loading through Pi", () => {
  it("loads directly from index.ts and registers the subagent tool, with no build step", async () => {
    const home = await delegationHome();

    const { extension } = await loadFromPi(home);

    expect(extension.tools.has("subagent")).toBe(true);
    const manifest = JSON.parse(await readFile(join(extensionRoot, "package.json"), "utf8")) as {
      scripts: Record<string, string>;
    };
    expect(Object.keys(manifest.scripts)).not.toContain("build");
  });

  it.each(["agents", "prompts", "skills", "templates"])("ships no bundled %s directory", (directory) => {
    expect(existsSync(join(extensionRoot, directory))).toBe(false);
  });

  it("has no agent to delegate to when no role is supplied", async () => {
    const home = await delegationHome();
    const children = await liveChildren({ released: true });
    const pi = await loadFromPi(home);

    await expect(pi.execute({ agent: "scout", task: "Look" }, toolContext(home.cwd))).rejects.toThrow(/scout/);

    expect(children.launches()).toEqual([]);
  });
});

describe("delegating to an externally supplied role", () => {
  async function delegate(reply: string) {
    const home = await delegationHome({ subagentExecution: "foreground" });
    await writeAgent(globalAgentsDir(home), "quokka-surveyor");
    const children = await liveChildren({ reply, released: true });
    const pi = await loadFromPi(home);
    const result = await pi.execute({ agent: "quokka-surveyor", task: "Survey the repository" }, toolContext(home.cwd));
    return { result, children };
  }

  it("returns a workflow-like JSON reply verbatim and starts no other task", async () => {
    const { result, children } = await delegate(WORKFLOW_REPLY);

    expect(result.content).toEqual([{ type: "text", text: WORKFLOW_REPLY }]);
    expect(result.isError).not.toBe(true);
    expect(children.launches()).toEqual(["Survey the repository"]);
  });
});

describe("what the terminal shows for a delegation", { timeout: 20_000 }, () => {
  it("shows the model, thinking level, usage and cost of a finished run beside its unchanged reply", async () => {
    const { home, pi } = await scoutSession({ reply: WORKFLOW_REPLY, released: true });

    const result = await pi.execute({ agent: "scout", task: "Look" }, toolContext(home.cwd));
    const shown = pi.renderResult(result, { expanded: true });

    expect(textOf(result)).toBe(WORKFLOW_REPLY);
    expect(shown).toContain("acme/fast");
    expect(shown).toContain("high");
    expect(shown).toMatch(/\$0\.\d+/);
    expect(shown).toMatch(/\b\d+(\.\d+)?m?s\b/);
  });

  it("keeps the reply, once and without a status, of a synthetic result whose details cannot be read", async () => {
    const pi = await loadFromPi(await delegationHome());
    const content = [{ type: "text", text: "Tokens expire late" }];

    const shown = pi.renderResult(withUnreadable({ content, details: {} }, "details"), { expanded: true });

    expect(shown.split("\n").map((row) => row.trimEnd())).toEqual(["Result of the call", "Tokens expire late"]);
  });

  it("reports the live progress of concurrent runs while they work", async () => {
    const updates: ToolResult[] = [];
    const { pi, cancel, call } = await runningReviews((update) => updates.push(update));

    await vi.waitFor(() => {
      const shown = pi.renderResult(updates.at(-1)!, { isPartial: true });
      for (const { task } of reviewTasks.tasks) expect(rowsOf(task, shown)).toMatch(/running[^]*grep/);
    }, patient);

    cancel.abort();
    await call.catch(() => undefined);
  });
});
