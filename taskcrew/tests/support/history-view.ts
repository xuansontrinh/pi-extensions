import { expect, vi } from "vitest";
import type { Pi } from "./display.js";
import { KEYS, patient } from "./inspection.js";

const INSPECTED = /\bTask \d+ of \d+\b/;
/** The first row of the list and the inspector says where Escape leads. */
const OPEN = /^← (?:Conversation|Task list)\b/m;

/** Without the rows of the conversation that can stay in sight above the view. */
const viewIn = (pi: Pi) => pi.screen().slice(Math.max(0, pi.screen().search(OPEN)));

export async function press(pi: Pi, ...keys: string[]): Promise<string> {
  keys.forEach((key) => pi.press(key));
  await pi.settle();
  return viewIn(pi);
}

/** Opens the list also if there is only one task, which /taskcrew inspects at once. */
export async function openList(pi: Pi): Promise<string> {
  pi.command("/taskcrew");
  // Keys would otherwise go to the parent's editor.
  await vi.waitFor(() => expect(pi.screen(), "the view of /taskcrew").toMatch(OPEN), patient);
  await pi.settle();
  return INSPECTED.test(viewIn(pi)) ? press(pi, "l") : viewIn(pi);
}

/** Ignore the selected task's number in the background and cancellation hints. */
export const numbersIn = (list: string): string[] => [...list.matchAll(/^[› ]*(#\d+)\b/gm)].map((match) => match[1]!);

/** Inspects the task with this number, whichever scope of the list it is in. */
export async function openTask(pi: Pi, number: number): Promise<string> {
  let list = await openList(pi);
  if (!numbersIn(list).includes(`#${number}`)) list = await press(pi, "\t");
  const listed = numbersIn(list);
  expect(listed).toContain(`#${number}`);
  const toTop = Array<string>(listed.length).fill(KEYS.up);
  return press(pi, ...toTop, ...Array<string>(listed.indexOf(`#${number}`)).fill(KEYS.down), "\r");
}

/** Escape would do something else in the parent's editor, so it is pressed only as often as needed. */
export async function closeView(pi: Pi): Promise<void> {
  while (OPEN.test(pi.screen())) await press(pi, KEYS.escape);
}
