import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { onTestFinished } from "vitest";

const removalObservers = new Set<(dir: string) => void>();

/** Calls `observe` with each temp dir just before it is removed, until the test finishes. */
export function observeRemovals(observe: (dir: string) => void): void {
  removalObservers.add(observe);
  onTestFinished(() => void removalObservers.delete(observe));
}

export async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "subagents-test-"));
  onTestFinished(async () => {
    for (const observe of removalObservers) observe(dir);
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

export async function writeFileIn(dir: string, relativePath: string, content: string): Promise<string> {
  const filePath = join(dir, relativePath);
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, content);
  return filePath;
}
