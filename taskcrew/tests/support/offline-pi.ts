import type { fauxProvider } from "@earendil-works/pi-ai";
import {
  createAgentSessionFromServices,
  createAgentSessionServices,
  ModelRuntime,
  type ExtensionFactory,
  type SessionManager,
  type SettingsManager,
} from "@earendil-works/pi-coding-agent";

interface OfflineOptions {
  cwd: string;
  agentDir: string;
  sessionManager: SessionManager;
  extensions: ExtensionFactory[];
  settingsManager?: SettingsManager;
  tools?: string[];
  excludeTools?: string[];
  resourceLoaderReloadOptions?: NonNullable<
    Parameters<typeof createAgentSessionServices>[0]["resourceLoaderReloadOptions"]
  >;
}

export async function createOfflineSession(
  { provider, getModel }: Pick<ReturnType<typeof fauxProvider>, "provider" | "getModel">,
  { extensions, ...options }: OfflineOptions,
) {
  const modelRuntime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false });
  modelRuntime.registerNativeProvider(provider);
  const services = await createAgentSessionServices({
    ...options,
    modelRuntime,
    resourceLoaderOptions: { noExtensions: true, extensionFactories: extensions },
  });
  const created = await createAgentSessionFromServices({ ...options, services, model: getModel() });
  return { ...created, services, diagnostics: services.diagnostics };
}
