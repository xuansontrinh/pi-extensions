import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";

/**
 * Gives every test file a compiler scratch area of its own. Pi reports at startup what others left in the area, so files
 * that shared one would show each other's leftovers.
 */
const dir = await realpath(await mkdtemp(join(tmpdir(), "subagents-test-local-")));
process.env["LOCALAPPDATA"] = dir;
// Windows refuses to remove what a killed process, or a run that still cleans up, holds for a moment.
afterAll(() => rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }), 30_000);
