import { onTestFinished, vi } from "vitest";
import { overlappingCalls, rowsOf, type openSavedPi, type Pi } from "./display.js";

export type Session = Awaited<ReturnType<typeof openSavedPi>>;
type Check = (shown: Pi) => Promise<void>;

export const SHOWN_AS = {
  completed: /completed|✓/,
  failed: /failed|✗/,
  cancelled: /cancelled|⊘/,
  running: /running|▶/,
  queued: /queued|○/,
};
export const statusIn = (rows: string) => Object.entries(SHOWN_AS).find(([, shown]) => shown.test(rows))?.[0];
export const statusesIn = (group: string) => overlappingCalls.map(({ task }) => statusIn(rowsOf(task, group)));

const UNAVAILABLE = /individual\s+(task\s+)?status(es)?\s+((is|are)\s+)?(unavailable|not\s+available)/gi;
export const noticesIn = (group: string) => group.match(UNAVAILABLE) ?? [];

/** The rows of a group whose only call has unverified outcomes. */
export const groupWithoutStatuses = (text: string, ...replies: string[]) => [
  "TASKCREW  Results · 1 call without statuses",
  "",
  "Result of the call (individual task statuses are unavailable)",
  text,
  ...replies,
];

export async function liveAndResumed({ pi, resume }: Pick<Session, "pi" | "resume">, check: Check) {
  await check(pi);
  await check(await resume());
}

export async function inEachLayout(pi: Pi, check: Check) {
  for (const change of [pi.settle, pi.toggleExpansion, pi.replaceRows]) {
    await change();
    await check(pi);
  }
}

export const inEveryView = (session: Session, check: Check) =>
  liveAndResumed(session, (shown) => inEachLayout(shown, check));

/** Pi exits when a render throws, which would take the other tests down with it. */
export function interceptExit() {
  const exit = vi.spyOn(process, "exit").mockReturnValue(undefined as never);
  onTestFinished(() => exit.mockRestore());
  return exit;
}

/** What another extension can put in the place of a value. */
export const unreadable: PropertyDescriptor = {
  get() {
    throw new Error("The value is gone");
  },
};

/** A copy in which only the value at the path, such as `tasks.0.status`, cannot be read. */
export function withUnreadable(saved: any, path: string): any {
  const [key = "", ...rest] = path.split(".");
  const copy = Array.isArray(saved) ? [...saved] : { ...saved };
  const property = rest.length > 0 ? { value: withUnreadable(saved[key], rest.join(".")) } : unreadable;
  return Object.defineProperty(copy, key, property);
}
