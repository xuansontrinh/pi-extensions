import { getFn, setFn } from "@vitest/runner";
import { beforeEach, expect, inject, vi } from "vitest";
import type { HeldRun, RegisteredTool, ToolContext } from "./delegation.js";
import { patient } from "./readiness.js";

export type Control = {
  submissions?: number;
  asyncSubmission?: true;
  secondTurn?: true;
  failureAfter?: "dialog" | "runner";
};

declare module "vitest" {
  interface ProvidedContext {
    delegationReliability: {
      mode:
        "delayed readiness" | "early assertion failure" | "assertion failure after readiness" | "early tool rejection";
      controls: Record<string, Control>;
    };
  }
}

const realWaitFor = vi.waitFor.bind(vi);
const pastShortDeadline = 1_100;

function observeWork() {
  const rescue = new AbortController();
  const pending = new Set<Promise<unknown>>();
  let submissions = 0;
  let abortParent: (() => Promise<void>) | undefined;
  function observe<T>(promise: Promise<T>, abort?: () => Promise<void>) {
    pending.add(promise);
    if (abort) abortParent = abort;
    const settled = () => {
      pending.delete(promise);
      if (abort) abortParent = undefined;
    };
    void promise.then(settled, settled);
    return promise;
  }
  return {
    rescue,
    pending,
    observe,
    get submissions() {
      return submissions;
    },
    own<T>(start: () => Promise<T>, abort?: () => Promise<void>) {
      submissions++;
      return observe(start(), abort);
    },
    async stop() {
      rescue.abort();
      await abortParent?.();
    },
  };
}

type ActiveControl = {
  work: ReturnType<typeof observeWork>;
  beforeDiscovery: () => Promise<void>;
  beforeTool?: (ctx: ToolContext) => void;
  heldRuns?: HeldRun[];
  toolFailure?: Error;
};

let active: ActiveControl | undefined;

vi.mock("../../src/agents.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/agents.js")>();
  return {
    ...actual,
    async discoverAgents(input: Parameters<typeof actual.discoverAgents>[0]) {
      await active?.beforeDiscovery();
      return actual.discoverAgents(input);
    },
  };
});

vi.mock("./delegation.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./delegation.js")>();

  function observeTool(tool: RegisteredTool) {
    const execute = tool.execute.bind(tool);
    tool.execute = (id, params, signal, update, ctx) => {
      if (!active) return execute(id, params, signal, update, ctx);
      const { beforeTool, toolFailure, work } = active;
      const signals = signal ? [signal, work.rescue.signal] : [work.rescue.signal];
      return work.own(() => {
        if (toolFailure) return Promise.reject(toolFailure);
        beforeTool?.(ctx);
        return execute(id, params, AbortSignal.any(signals), update, ctx);
      });
    };
    return tool;
  }

  return {
    ...actual,
    holdRuns() {
      const runs = actual.holdRuns();
      if (active) active.heldRuns = runs;
      return runs;
    },
    sessionTool: (...args: Parameters<typeof actual.sessionTool>) => observeTool(actual.sessionTool(...args)),
    async loadExtension() {
      const extension = await actual.loadExtension();
      observeTool(extension.tool);
      const shutdown = extension.shutdown;
      extension.shutdown = (...args) => {
        const result = shutdown(...args);
        return active?.work.observe(result) ?? result;
      };
      return extension;
    },
  };
});

vi.mock("./display.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./display.js")>();
  return {
    ...actual,
    async openSavedPi(...args: Parameters<typeof actual.openSavedPi>) {
      const saved = await actual.openSavedPi(...args);
      const session = saved.pi.runtime.session;
      const prompt = session.prompt.bind(session);
      vi.spyOn(session, "prompt").mockImplementation((...input) => {
        const work = active?.work;
        return work
          ? work.own(
              () => prompt(...input),
              () => session.abort(),
            )
          : prompt(...input);
      });
      return saved;
    },
  };
});

beforeEach(async ({ task }) => {
  const { mode, controls } = inject("delegationReliability");
  const control = controls[task.name];
  if (!control) return;

  const { gate } = await import("./display.js");
  const body = getFn(task);
  setFn(task, async () => {
    const work = observeWork();
    const permit = gate();
    const failure = new Error(`controlled ${mode}`);
    let waits = 0;
    let discoveries = 0;
    let applied = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let delayedDiscovery = false;
    let shortDeadlineExpired = false;
    const controlRun: ActiveControl = {
      work,
      async beforeDiscovery() {
        if (!work.submissions || ++discoveries <= (control.secondTurn ? 2 : 0)) return;
        delayedDiscovery = true;
        if (shortDeadlineExpired) permit.open();
        await permit.opened;
      },
    };
    const afterReadiness = mode === "assertion failure after readiness";
    const startupFailure = mode === "early assertion failure" && Boolean(control.failureAfter);
    const blockedWork = observeWork();
    const emergencyRelease = gate();
    function observeBlocked<T>(start: () => Promise<T>, released: T) {
      // Rescue can unblock the caller without counting as settlement of the original dialog or runner.
      return Promise.race([blockedWork.own(start), emergencyRelease.opened.then(() => released)]);
    }

    let restoreRunner: (() => void) | undefined;
    if (afterReadiness && control.failureAfter === "runner") {
      const runner = vi.mocked((await import("../../src/runner.js")).runAgent);
      const { failed } = await import("./delegation.js");
      controlRun.beforeTool = () => {
        const run = runner.getMockImplementation();
        if (!run) throw new Error("Expected the blocked runner fixture to be installed before submission");
        restoreRunner = () => runner.mockImplementation(run);
        runner.mockImplementation((options) => observeBlocked(() => run(options), failed("emergency release")));
      };
    } else if (afterReadiness && control.failureAfter === "dialog") {
      controlRun.beforeTool = ({ ui }) => {
        const confirm = ui.confirm.bind(ui);
        ui.confirm = (...args) => observeBlocked(() => confirm(...args), false);
      };
    }

    active = controlRun;
    if (mode === "early tool rejection") controlRun.toolFailure = failure;
    if (afterReadiness || (mode === "early assertion failure" && !startupFailure)) permit.open();

    const waiting = vi.spyOn(vi, "waitFor").mockImplementation(async (check, options) => {
      if (mode === "early tool rejection") return realWaitFor(check);
      if (applied || (!work.submissions && !control.asyncSubmission) || ++waits <= (control.secondTurn ? 1 : 0)) {
        return realWaitFor(check, options);
      }
      if (afterReadiness) {
        await realWaitFor(check, patient);
        expect(blockedWork.submissions, `opened ${control.failureAfter} count`).toBe(1);
        expect(blockedWork.pending.size, `pending ${control.failureAfter} at the injected failure`).toBe(1);
      }
      if (mode === "early assertion failure" || afterReadiness) {
        if (control.asyncSubmission && !work.submissions) {
          await realWaitFor(() => expect(work.submissions, "the asynchronous batch submission").toBe(1), patient);
        }
        if (work.submissions < (control.submissions ?? 1)) return realWaitFor(check, options);
        applied = true;
        if (startupFailure) permit.open();
        expect(work.pending.size, "pending work at the injected failure").toBeGreaterThan(0);
        throw failure;
      }
      applied = true;
      const result = realWaitFor(check, options);
      // The short wait must already be running when we schedule the release.
      timer = setTimeout(() => {
        shortDeadlineExpired = true;
        if (delayedDiscovery) permit.open();
      }, pastShortDeadline);
      return result;
    });

    let callbackSettled: Promise<unknown> | undefined;
    try {
      const callback = body();
      if (afterReadiness || startupFailure) {
        callbackSettled = Promise.allSettled([callback]);
        await realWaitFor(() => callbackSettled, patient);
      }
      if (mode !== "delayed readiness") {
        await expect(callback, "the callback preserves the injected failure").rejects.toBe(failure);
      } else {
        await callback;
        expect(delayedDiscovery && shortDeadlineExpired, "agent discovery was held beyond the short deadline").toBe(
          true,
        );
      }
      expect(work.pending.size, "work still pending when the callback returned").toBe(0);
      if (afterReadiness) {
        expect(blockedWork.pending.size, `${control.failureAfter} still pending when the callback returned`).toBe(0);
      }
    } finally {
      setFn(task, body);
      waiting.mockRestore();
      clearTimeout(timer);
      try {
        let stopping: Promise<void> | undefined;
        if (work.pending.size && control.asyncSubmission) {
          // The batch caller wraps execute in another promise; drain normally rather than rejecting that abandoned promise.
          const { answerRuns, completed } = await import("./delegation.js");
          const result = completed("released by the reliability check");
          answerRuns(() => result);
          for (const run of controlRun.heldRuns ?? []) if (!run.finished) run.finish(result);
        } else if (work.pending.size) {
          stopping = work.stop();
        }
        permit.open();
        emergencyRelease.open();
        await realWaitFor(async () => {
          await stopping;
          await callbackSettled;
          expect(work.pending.size, "emergency cleanup").toBe(0);
        }, patient);
      } finally {
        restoreRunner?.();
        active = undefined;
      }
    }
  });
});
