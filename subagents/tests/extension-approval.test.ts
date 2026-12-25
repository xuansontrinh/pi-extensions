import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { resolveAgentExtensions } from "../src/extensions.js";
import { runAgent } from "../src/runner.js";
import {
  callTool,
  completed,
  delegationHome,
  sessionTool,
  textOf,
  toolContext,
  writeAgent,
} from "./support/delegation.js";
import { writeFileIn } from "./support/temp-dir.js";

vi.mock("../src/runner.js");

it("discloses a remote-looking extension's absolute local fallback before Pi resolves it", async () => {
  const home = await delegationHome();
  vi.stubEnv("PI_OFFLINE", "1");
  const dir = join(home.cwd, ".pi", "agents");
  const source = "https://forge.invalid/../../guard.mjs";
  const fallback = await writeFileIn(dir, "guard.mjs", "export default () => {};");
  await writeAgent(dir, "project", [`extensions: ${JSON.stringify([source])}`]);
  vi.mocked(runAgent).mockImplementationOnce(async ({ agent }) =>
    completed((await resolveAgentExtensions({ ...home, agent })).join("\n")),
  );
  const confirm = vi.fn(async (_title: string, _message: string) => {
    expect(runAgent).not.toHaveBeenCalled();
    return true;
  });

  const result = await callTool(
    sessionTool(home),
    { agent: "project", task: "Look" },
    toolContext(home.cwd, { hasUI: true, ui: { confirm } }),
  );

  expect(textOf(result)).toBe(fallback);
  expect(confirm).toHaveBeenCalledTimes(1);
  const disclosure = confirm.mock.calls[0]?.[1];
  expect(disclosure).toContain(source);
  expect(disclosure).toContain(fallback);
});
