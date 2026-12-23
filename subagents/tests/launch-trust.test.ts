import { parseArgs } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { runAgent } from "../src/runner.js";
import {
  callTool,
  delegationHome,
  globalAgentsDir,
  saveProjectTrust,
  sessionTool,
  textOf,
  toolContext,
  writeAgent,
} from "./support/delegation.js";
import { agentEnd, assistantEnd, jsonl, sessionHeader, settled } from "./support/pi-events.js";
import { standInPi } from "./support/stand-in-pi.js";

vi.mock("../src/runner.js");

describe("the project trust of a child in a repository saved as trusted", () => {
  it.each([
    ["is refused when the parent session refuses it", false, false],
    ["is left to Pi when the parent session trusts the project", true, undefined],
  ])("%s", async (_case, trustedByParent, override) => {
    const home = await delegationHome();
    await writeAgent(globalAgentsDir(home), "scout");
    await saveProjectTrust(home, JSON.stringify({ [home.cwd]: true }));
    const standIn = await standInPi([{ stdout: jsonl(sessionHeader, assistantEnd("done"), agentEnd(), settled()) }]);
    const runner = await vi.importActual<typeof import("../src/runner.js")>("../src/runner.js");
    vi.mocked(runAgent).mockImplementation((options) => runner.runAgent({ ...options, pi: standIn.pi }));

    const ctx = toolContext(home.cwd, { isProjectTrusted: () => trustedByParent });
    const result = await callTool(sessionTool(home), { agent: "scout", task: "Look" }, ctx);

    expect(textOf(result)).toBe("done");
    expect(parseArgs((await standIn.readInvocation()).args).projectTrustOverride).toBe(override);
  });
});
