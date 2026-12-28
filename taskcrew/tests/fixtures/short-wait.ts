import { expect, onTestFinished, vi } from "vitest";
import { gate } from "../support/display.js";

export function delayOperation<Args extends unknown[], Result>(operation: (...args: Args) => Promise<Result>) {
  const release = gate();
  onTestFinished(release.open);
  return {
    release: release.open,
    async run(...args: Args) {
      await release.opened;
      return operation(...args);
    },
  };
}

export async function waitPastShortDeadline(
  check: () => void,
  symptom: string | RegExp,
  wait: () => Promise<unknown>,
  release: () => void,
) {
  let shortWaitExpired = false;
  const ready = Promise.resolve()
    .then(wait)
    .then(() => expect(shortWaitExpired, "readiness before the delayed operation was released").toBe(true));
  const short = expect(vi.waitFor(check))
    .rejects.toThrow(symptom)
    .then(() => {
      shortWaitExpired = true;
    })
    .finally(release);
  for (const result of await Promise.allSettled([short, ready])) {
    if (result.status === "rejected") throw result.reason;
  }
}
