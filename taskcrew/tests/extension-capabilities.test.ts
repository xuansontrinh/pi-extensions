import { fileURLToPath } from "node:url";
import { createEventBus, discoverAndLoadExtensions } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { delegationHome } from "./support/delegation.js";

it("answers a parent extension's capability query synchronously only after initialization", async () => {
  const { cwd, agentDir } = await delegationHome();
  const events = createEventBus();
  const respond = vi.fn();
  const channel = "subagents:capabilities";

  events.emit(channel, { respond });
  expect(respond).not.toHaveBeenCalled();

  const entry = fileURLToPath(new URL("../index.ts", import.meta.url));
  const { errors, extensions } = await discoverAndLoadExtensions([entry], cwd, agentDir, events);
  expect(errors).toEqual([]);
  expect(extensions).toHaveLength(1);

  events.emit(channel, { respond });
  expect(respond.mock.calls).toEqual([[{ agentExtensions: true }]]);
});
