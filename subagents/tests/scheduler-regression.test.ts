import { describe, expect, it } from "vitest";
import { createScheduler } from "../src/scheduler.js";

describe("createScheduler failures", () => {
  it("releases the slot when the work throws before returning a promise", async () => {
    const scheduler = createScheduler({ maxConcurrency: 1 });

    await expect(
      scheduler.schedule(() => {
        throw new Error("threw");
      }),
    ).rejects.toThrow("threw");

    await expect(scheduler.schedule(async () => "next")).resolves.toBe("next");
  });

  it("starts work immediately while capacity is free", async () => {
    const scheduler = createScheduler({ maxConcurrency: 2 });
    const started: string[] = [];
    const hold = new Promise<void>(() => undefined);

    void scheduler.schedule(() => (started.push("a"), hold));
    void scheduler.schedule(() => (started.push("b"), hold));

    expect(started).toEqual(["a", "b"]);
  });
});
