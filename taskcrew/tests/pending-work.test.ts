import { expect, it } from "vitest";
import { gate } from "./support/display.js";
import { withPendingWork } from "./support/temp-dir.js";

it("settles other work even when a release throws", async () => {
  const failure = new Error("release failed");
  const other = gate();
  let settled = false;

  await expect(
    withPendingWork(async (track) => {
      track(Promise.resolve(), () => {
        throw failure;
      });
      track(
        other.opened.then(() => {
          settled = true;
        }),
        other.open,
      );
    }),
  ).rejects.toBe(failure);

  expect(settled).toBe(true);
});
