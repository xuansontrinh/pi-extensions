export interface Scheduler {
  schedule<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T>;
  /** Work that already runs goes on, also if it is more than the new limit allows. */
  setMaxConcurrency(limit: number): void;
}

interface Waiting {
  start(): void;
  cancel(): void;
}

export function createScheduler({ maxConcurrency }: { maxConcurrency: number }): Scheduler {
  const queue: Waiting[] = [];
  let running = 0;

  function startWaiting() {
    while (running < maxConcurrency) {
      const next = queue.shift();
      if (!next) return;
      running++;
      next.start();
    }
  }

  return {
    setMaxConcurrency(limit) {
      maxConcurrency = limit;
      startWaiting();
    },

    schedule<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
      return new Promise<T>((resolve, reject) => {
        if (signal?.aborted) {
          reject(new Error("Cancelled before it started."));
          return;
        }
        const waiting: Waiting = {
          start() {
            signal?.removeEventListener("abort", waiting.cancel);
            new Promise<T>((began) => began(work())).then(resolve, reject).finally(() => {
              running--;
              startWaiting();
            });
          },
          cancel() {
            queue.splice(queue.indexOf(waiting), 1);
            reject(new Error("Cancelled before it started."));
          },
        };
        signal?.addEventListener("abort", waiting.cancel, { once: true });
        queue.push(waiting);
        startWaiting();
      });
    },
  };
}
