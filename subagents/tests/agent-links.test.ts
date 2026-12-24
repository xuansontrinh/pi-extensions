import { mkdir, readFile, symlink } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { discoverAgents } from "../src/agents.js";
import {
  answerRuns,
  callTool,
  completed,
  delegationHome,
  globalAgentsDir,
  sessionTool,
  textOf,
  toolContext,
  writeAgent,
  type Home,
} from "./support/delegation.js";
import { makeTempDir } from "./support/temp-dir.js";

vi.mock("../src/runner.js");
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, readFile: vi.fn(actual.readFile) };
});

async function linkInProject({ cwd }: Home, target: string) {
  const dir = join(cwd, ".pi", "agents");
  await mkdir(dir, { recursive: true });
  const link = join(dir, "linked.md");
  await symlink(target, link);
  return link;
}

// Creating a link needs extra rights on Windows.
describe.skipIf(process.platform === "win32")("a link among the agent definitions", () => {
  it("is read when it leads to a regular file, also through another link", async () => {
    const home = await delegationHome();
    const elsewhere = await makeTempDir();
    const between = join(elsewhere, "between.md");
    await symlink(await writeAgent(elsewhere, "local"), between);

    const link = await linkInProject(home, between);

    expect(await discoverAgents(home)).toMatchObject({
      agents: [{ name: "local", source: "project", filePath: link }],
      diagnostics: [],
    });
  });

  // The null device ends at once, so this cannot hang even if it is read.
  it.each([
    ["a device", async () => "/dev/null", /regular file/],
    ["a directory", makeTempDir, /regular file/],
    ["nothing", async () => "missing.md", /ENOENT/],
  ])("is skipped unread with a diagnostic when it leads to %s", async (_what, target, message) => {
    const home = await delegationHome();
    await writeAgent(globalAgentsDir(home), "scout");
    const link = await linkInProject(home, await target());

    const { agents, diagnostics } = await discoverAgents(home);

    expect(agents.map(({ name }) => name)).toEqual(["scout"]);
    expect(diagnostics).toEqual([{ filePath: link, message: expect.stringMatching(message) }]);
    expect(readFile).not.toHaveBeenCalledWith(link, expect.anything());
  });

  it("to a device is not read when a global agent runs in a project that is not trusted", async () => {
    const home = await delegationHome();
    await writeAgent(globalAgentsDir(home), "scout");
    const link = await linkInProject(home, "/dev/null");
    answerRuns(() => completed("done"));

    const ctx = toolContext(home.cwd, { isProjectTrusted: () => false });
    const result = await callTool(sessionTool(home), { agent: "scout", task: "Look" }, ctx);

    expect(textOf(result)).toBe("done");
    expect(readFile).not.toHaveBeenCalledWith(link, expect.anything());
  });
});
