import { EXTENSION_MARKER, INSTRUCTIONS } from "../benchmarks/local-workload.js";
import { localReply } from "./local-pi.js";

export const variants = ["startup", "startup-instructions", "startup-local-extension"] as const;
export type Variant = (typeof variants)[number];

export const privateInstructions = "Synthetic private instruction: inspect the blue binder.";
export const receiverPath = "/synthetic-private/taskcrew/src/instruction-receiver.ts";
export const privatePath = "/synthetic-private/profile/extensions/marker.ts";
export const rawWarning = `Synthetic private startup warning from ${privatePath}`;
export const mainTimings = `--- Startup Timings: main ---
  parseArgs: 3ms
  runMigrations: 0ms
  createSessionManager: 4ms
  createRuntime: 0ms
  createAgentSessionRuntime: 35ms
  readPipedStdin: 1ms
  prepareInitialMessage: 0ms
  initTheme: 1ms
  resolveModelScope: 0ms
  createAgentSession: 0ms
  TOTAL: 44ms
-----------------------------
`;

export function extensionTimings(path: string, moduleImport: number, factory: number): string {
  return `--- Startup Timings: extensions ---
  ${path} module import: ${moduleImport}ms
  ${path} factory: ${factory}ms
  TOTAL: ${moduleImport + factory}ms
-----------------------------------
`;
}

const extensionDiagnostics = {
  startup: "",
  "startup-instructions": extensionTimings(receiverPath, 21, 1),
  "startup-local-extension": extensionTimings(privatePath, 9, 2),
};

export interface Sample {
  spawnedAt?: number;
  requestedAt?: number;
  diagnostics: string;
  systemPrompt: string;
  reply: string;
  cleanup: () => void | Promise<void>;
}

export function scriptedSample(variant: Variant): Sample {
  const marker =
    variant === "startup-instructions" ? INSTRUCTIONS : variant === "startup-local-extension" ? EXTENSION_MARKER : "";
  return {
    spawnedAt: 100,
    requestedAt: 175,
    diagnostics: `${rawWarning}\n\n${extensionDiagnostics[variant]}${mainTimings}`,
    systemPrompt: `${privateInstructions}\n${marker}`,
    reply: localReply,
    cleanup() {},
  };
}
