import { setTimeout as sleep } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { createScheduler } from "../src/scheduler.js";

interface Job {
  name: string;
  resolve(value?: string): void;
  reject(error: Error): void;
}

function jobs(scheduler: ReturnType<typeof createScheduler>, signal?: AbortSignal) {
  const started: string[] = [];
  const running = new Set<string>();
  let peak = 0;
  const held = new Map<string, Job>();

  function submit(name: string, itsSignal = signal) {
    return scheduler.schedule(
      () =>
        new Promise<string>((resolve, reject) => {
          started.push(name);
          running.add(name);
          peak = Math.max(peak, running.size);
          held.set(name, {
            name,
            resolve: (value = name) => {
              running.delete(name);
              resolve(value);
            },
            reject: (error) => {
              running.delete(name);
              reject(error);
            },
          });
        }),
      itsSignal,
    );
  }

  const job = (name: string) => {
    const found = held.get(name);
    if (!found) throw new Error(`${name} has not started`);
    return found;
  };
  return { submit, job, started, peak: () => peak };
}

describe("createScheduler", () => {
  it("never runs more tasks at once than the limit across overlapping callers", async () => {
    const scheduler = createScheduler({ maxConcurrency: 2 });
    const { submit, job, started, peak } = jobs(scheduler);

    const firstCall = ["a0", "a1", "a2"].map((name) => submit(name));
    const secondCall = ["b0", "b1"].map((name) => submit(name));
    await sleep(20);
    expect(started).toEqual(["a0", "a1"]);

    for (const name of ["a0", "a1", "a2", "b0", "b1"]) {
      await sleep(20);
      job(name).resolve();
    }
    await Promise.all([...firstCall, ...secondCall]);

    expect(started).toHaveLength(5);
    expect(peak()).toBe(2);
  });

  it("starts queued work in submission order as capacity frees", async () => {
    const { submit, job, started } = jobs(createScheduler({ maxConcurrency: 2 }));

    const all = ["t0", "t1", "t2", "t3", "t4"].map((name) => submit(name));
    await sleep(20);
    expect(started).toEqual(["t0", "t1"]);

    job("t1").resolve();
    await sleep(20);
    expect(started).toEqual(["t0", "t1", "t2"]);

    job("t2").resolve();
    await sleep(20);
    expect(started).toEqual(["t0", "t1", "t2", "t3"]);

    job("t0").resolve();
    await sleep(20);
    expect(started).toEqual(["t0", "t1", "t2", "t3", "t4"]);

    for (const name of ["t3", "t4"]) job(name).resolve();
    await Promise.all(all);
  });

  it("resolves each submission with the value its own work produced", async () => {
    const { submit, job } = jobs(createScheduler({ maxConcurrency: 1 }));

    const first = submit("first");
    const second = submit("second");
    await sleep(20);
    job("first").resolve("first value");
    await sleep(20);
    job("second").resolve("second value");

    await expect(Promise.all([first, second])).resolves.toEqual(["first value", "second value"]);
  });

  it("releases capacity when running work fails", async () => {
    const { submit, job, started } = jobs(createScheduler({ maxConcurrency: 1 }));

    const failing = submit("failing");
    const next = submit("next");
    await sleep(20);
    expect(started).toEqual(["failing"]);

    job("failing").reject(new Error("work failed"));
    await expect(failing).rejects.toThrow("work failed");
    await sleep(20);

    expect(started).toEqual(["failing", "next"]);
    job("next").resolve();
    await next;
  });

  it("cancelled queued work never starts and does not hold a slot", async () => {
    const { submit, job, started } = jobs(createScheduler({ maxConcurrency: 1 }));
    const cancelQueued = new AbortController();

    const running = submit("running");
    const cancelled = submit("cancelled", cancelQueued.signal);
    const later = submit("later");
    await sleep(20);
    cancelQueued.abort();
    await expect(cancelled).rejects.toBeInstanceOf(Error);

    job("running").resolve();
    await sleep(20);

    expect(started).toEqual(["running", "later"]);
    job("later").resolve();
    await Promise.all([running, later]);
  });

  it("work whose signal is already aborted never starts", async () => {
    const { submit, job, started } = jobs(createScheduler({ maxConcurrency: 1 }));
    const aborted = new AbortController();
    aborted.abort();

    await expect(submit("late", aborted.signal)).rejects.toBeInstanceOf(Error);
    const next = submit("next");
    await sleep(20);

    expect(started).toEqual(["next"]);
    job("next").resolve();
    await next;
  });

  it("keeps the slot of cancelled running work until that work settles", async () => {
    const { submit, job, started } = jobs(createScheduler({ maxConcurrency: 1 }));
    const cancelRunning = new AbortController();

    const running = submit("running", cancelRunning.signal);
    const waiting = submit("waiting");
    await sleep(20);
    cancelRunning.abort();
    await sleep(20);
    expect(started).toEqual(["running"]);

    job("running").reject(new Error("cancelled"));
    await expect(running).rejects.toThrow("cancelled");
    await sleep(20);

    expect(started).toEqual(["running", "waiting"]);
    job("waiting").resolve();
    await waiting;
  });
});
