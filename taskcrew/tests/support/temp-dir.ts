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

export async function makeDisposableTempDir() {
  const dir = await mkdtemp(join(tmpdir(), "subagents-test-"));
  return { dir, remove: () => rm(dir, { recursive: true, force: true }) };
}

export async function makeTempDir(): Promise<string> {
  const { dir, remove } = await makeDisposableTempDir();
  onTestFinished(async () => {
    for (const observe of removalObservers) observe(dir);
    await remove();
  });
  return dir;
}

type Release = () => void | Promise<void>;
type Track = <T>(work: Promise<T>, release: Release) => Promise<T>;

export async function withPendingWork<T>(body: (track: Track) => Promise<T>): Promise<T> {
  const pending: { work: Promise<unknown>; release: Release }[] = [];
  const track: Track = (work, release) => {
    // Work can reject before the body reaches its next assertion; report it when draining the scope.
    void work.catch(() => undefined);
    pending.push({ work, release });
    return work;
  };
  let succeeded = false;
  try {
    const result = await body(track);
    succeeded = true;
    return result;
  } finally {
    const results = await Promise.allSettled(
      pending.flatMap(({ work, release }) => [work, Promise.resolve().then(release)]),
    );
    if (succeeded) {
      for (const result of results) if (result.status === "rejected") throw result.reason;
    }
  }
}

export async function writeFileIn(dir: string, relativePath: string, content: string): Promise<string> {
  const filePath = join(dir, relativePath);
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, content);
  return filePath;
}
