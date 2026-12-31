import { parentPort, workerData } from "node:worker_threads";
import { fauxProvider } from "@earendil-works/pi-ai";
import {
  createAgentSessionRuntime,
  InteractiveMode,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { default: taskcrew } = await jiti.import("../../index.ts");
const { createOfflineSession, terminalDefaults } = await jiti.import("../support/offline-pi.ts");
const { cwd, agentDir } = workerData;
let editor;
let onInput;

const model = fauxProvider();
const runtime = await createAgentSessionRuntime(
  (options) =>
    createOfflineSession(model, {
      ...options,
      settingsManager: SettingsManager.inMemory({ quietStartup: true }),
      extensions: [
        taskcrew,
        (api) => {
          api.on("session_start", (_event, ctx) => {
            editor = ctx.ui;
          });
          api.registerCommand("demo-hello", {
            description: "Demo greeting",
            handler: async () => parentPort.postMessage({ greeted: true }),
          });
        },
      ],
    }),
  { cwd, agentDir, sessionManager: SessionManager.inMemory(cwd) },
);

const mode = new InteractiveMode(runtime, {
  terminal: {
    ...terminalDefaults,
    columns: 110,
    rows: 35,
    start(input) {
      onInput = input;
    },
    write(text) {
      parentPort.postMessage({ text, editor: editor?.getEditorText() });
    },
  },
});
parentPort.on("message", (keys) => {
  keys.forEach((key) => onInput(key));
  parentPort.postMessage({ editor: editor.getEditorText() });
});
await mode.run();
