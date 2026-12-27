const powershellKinds = ["normal", "interrupted"] as const;
const scenarios = {
  powershell: powershellKinds,
  cancellation: ["cancellation"],
  both: [...powershellKinds, "cancellation"],
} as const;
export type DiagnosticKind = (typeof scenarios.both)[number];

export interface Observation {
  startMs: number;
  interruptMs?: number;
  exitMs: number;
  closeMs: number;
  returnMs?: number;
  filesDuring: string[];
  filesAtReturn: string[];
  filesAfter: string[];
}

export class IncompleteNativeObservation extends Error {}

type Observe = (kind: DiagnosticKind, attempt: number) => Promise<Observation>;
type Summary = { attempts: number; transient: number; persistent: number };
const policyFile = /(?:^|[\\/])__PSScriptPolicyTest_[^\\/]+\.(?:ps1|psm1)$/i;

function complete(kind: DiagnosticKind, observation: Observation): boolean {
  const { startMs, interruptMs, exitMs, closeMs, returnMs, filesDuring, filesAtReturn, filesAfter } = observation;
  return (
    [startMs, exitMs, closeMs].every(Number.isFinite) &&
    startMs <= exitMs &&
    exitMs <= closeMs &&
    (interruptMs === undefined
      ? kind !== "interrupted"
      : Number.isFinite(interruptMs) && startMs <= interruptMs && interruptMs <= exitMs) &&
    (returnMs === undefined || (Number.isFinite(returnMs) && startMs <= returnMs)) &&
    [filesDuring, filesAtReturn, filesAfter].every(
      (files) => Array.isArray(files) && files.every((file) => typeof file === "string"),
    )
  );
}

function elapsedRun(kind: DiagnosticKind, attempt: number, observation: Observation) {
  const { startMs, interruptMs, exitMs, closeMs, returnMs, filesDuring, filesAtReturn, filesAfter } = observation;
  return {
    kind,
    attempt,
    ...(interruptMs === undefined ? {} : { interruptMs: interruptMs - startMs }),
    exitMs: exitMs - startMs,
    closeMs: closeMs - startMs,
    ...(returnMs === undefined ? {} : { returnMs: returnMs - startMs }),
    filesDuring: filesDuring.length,
    filesAtReturn: filesAtReturn.length,
    filesAfter: filesAfter.length,
    policyFiles: {
      during: filesDuring.filter((name) => policyFile.test(name)).length,
      atReturn: filesAtReturn.filter((name) => policyFile.test(name)).length,
      after: filesAfter.filter((name) => policyFile.test(name)).length,
    },
  };
}

export async function runWindowsDiagnostics(
  { scenario = "both", repetitions = 10 }: { scenario?: string | undefined; repetitions?: number | string | undefined },
  observe?: Observe,
) {
  if (scenario !== "powershell" && scenario !== "cancellation" && scenario !== "both") {
    throw new Error("Windows diagnostics scenario must be powershell, cancellation, or both.");
  }
  const times = typeof repetitions === "string" && /^\d+$/.test(repetitions) ? Number(repetitions) : repetitions;
  if (typeof times !== "number" || !Number.isInteger(times) || times < 1 || times > 30) {
    throw new Error("Windows diagnostics repetitions must be a whole number from 1 to 30.");
  }
  if (!observe && process.platform !== "win32") throw new Error("Native Windows diagnostics require Windows.");
  const inspect = observe ?? (await import("./windows-diagnostics-native.js")).observeWindows;
  const runs: ReturnType<typeof elapsedRun>[] = [];
  const summary: Partial<Record<DiagnosticKind, Summary>> = {};
  for (let attempt = 1; attempt <= times; attempt++) {
    for (const kind of scenarios[scenario]) {
      try {
        const observation = await inspect(kind, attempt);
        if (!complete(kind, observation)) throw new Error();
        runs.push(elapsedRun(kind, attempt, observation));
        const counts = (summary[kind] ??= { attempts: 0, transient: 0, persistent: 0 });
        const remaining = new Set(observation.filesAfter);
        counts.attempts++;
        if (observation.filesAtReturn.some((name) => !remaining.has(name))) counts.transient++;
        if (remaining.size > 0) counts.persistent++;
      } catch (error) {
        const reason = !observe && error instanceof IncompleteNativeObservation ? ` ${error.message}` : "";
        throw new Error(`Incomplete Windows diagnostics observation: ${kind}, attempt ${attempt}.${reason}`);
      }
    }
  }
  return { runs, summary };
}
