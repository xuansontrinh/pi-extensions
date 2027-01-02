import type { fauxProvider } from "@earendil-works/pi-ai";
import {
  createAgentSessionFromServices,
  createAgentSessionServices,
  ModelRuntime,
  type EventBus,
  type ExtensionFactory,
  type SessionManager,
  type SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { Terminal } from "@earendil-works/pi-tui";

export const LARGE = { columns: 100, rows: 30 };
const noop = () => {};
export const terminalDefaults: Terminal = {
  ...LARGE,
  start: noop,
  stop: noop,
  write: noop,
  async drainInput() {},
  kittyProtocolActive: false,
  moveBy: noop,
  hideCursor: noop,
  showCursor: noop,
  clearLine: noop,
  clearFromCursor: noop,
  clearScreen: noop,
  setTitle: noop,
  setProgress: noop,
  setProgramStatus: noop,
};

interface OfflineOptions {
  cwd: string;
  agentDir: string;
  sessionManager: SessionManager;
  extensions: ExtensionFactory[];
  eventBus?: EventBus;
  settingsManager?: SettingsManager;
  tools?: string[];
  excludeTools?: string[];
  resourceLoaderReloadOptions?: NonNullable<
    Parameters<typeof createAgentSessionServices>[0]["resourceLoaderReloadOptions"]
  >;
}

type OfflineModel = Pick<ReturnType<typeof fauxProvider>, "provider" | "getModel">;

export async function createOfflineServices(
  { provider, getModel }: OfflineModel,
  { extensions, eventBus, ...options }: OfflineOptions,
) {
  const modelRuntime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false });
  modelRuntime.registerNativeProvider(provider);
  const services = await createAgentSessionServices({
    ...options,
    modelRuntime,
    resourceLoaderOptions: { noExtensions: true, extensionFactories: extensions, ...(eventBus && { eventBus }) },
  });
  return { services, model: getModel() };
}

export async function createOfflineSession(faux: OfflineModel, options: OfflineOptions) {
  const { services, model } = await createOfflineServices(faux, options);
  const created = await createAgentSessionFromServices({ ...options, services, model });
  return { ...created, services, diagnostics: services.diagnostics };
}
