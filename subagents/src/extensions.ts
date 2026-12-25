import { statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DefaultPackageManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { AgentDefinition } from "./types.js";

export const isRemoteExtensionSource = (source: string): boolean =>
  /^(?:npm:|git:|(?:https?|ssh):\/\/)/i.test(source.trim());

export function describeExtensionSource(filePath: string, declared: string): string {
  const source = declared.trim();
  if (source.startsWith("npm:") || source.startsWith("builtin:")) return source;
  if (isRemoteExtensionSource(source)) {
    // Pi can fall back to a local path, which need not exist yet at approval time.
    return `${source} (possible local fallback: ${resolve(dirname(filePath), source)})`;
  }
  if (source.startsWith("file://")) {
    try {
      return fileURLToPath(source);
    } catch {
      return `${source} (invalid local file URL)`;
    }
  }
  if (source === "~" || source.startsWith("~/") || (process.platform === "win32" && source.startsWith("~\\"))) {
    return join(process.env.HOME || homedir(), source.slice(2));
  }
  if (process.platform === "win32" && !source.includes("\\")) {
    const drive = /^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i.exec(source);
    if (drive) return resolve(`${drive[1]}:\\`, drive[2] ?? "");
  }
  return resolve(dirname(filePath), source);
}

export async function resolveAgentExtensions({
  agent,
  agentDir,
  cwd,
  signal,
}: {
  agent: AgentDefinition;
  agentDir: string;
  cwd: string;
  signal?: AbortSignal;
}): Promise<string[]> {
  if (!agent.extensions?.length) return [];
  signal?.throwIfAborted();
  const manager = new DefaultPackageManager({
    cwd: dirname(agent.filePath),
    agentDir,
    settingsManager: SettingsManager.create(cwd, agentDir, { projectTrusted: false }),
    commandOutput: "capture",
  });
  const paths = new Set<string>();
  const npmRoots = new Map<string, string>();
  for (const source of new Set(agent.extensions.map((source) => source.trim()))) {
    signal?.throwIfAborted();
    try {
      if (source.startsWith("builtin:")) throw new Error("Use a local extension or package, not a built-in source.");
      const { extensions, installFailures } = await manager.resolveExtensionSources([source], { temporary: true });
      signal?.throwIfAborted();
      const failure = installFailures?.[0];
      if (failure) throw new Error(`Installation failed: ${failure.message}`);
      const entries: string[] = [];
      for (const { path, enabled, metadata } of extensions) {
        if (!enabled) continue;
        if (source.startsWith("npm:") && metadata.packageRoot) {
          const previous = npmRoots.get(metadata.packageRoot);
          if (previous && previous !== source)
            throw new Error(
              `Shares Pi's npm install path with "${previous}"; declare only one specification per package.`,
            );
          npmRoots.set(metadata.packageRoot, source);
        }
        // Pi returns the directory itself when it has no package resources. Only forward an actual entry point.
        const entry =
          path === metadata.packageRoot
            ? ["index.ts", "index.js"]
                .map((name) => join(path, name))
                .find((file) => statSync(file, { throwIfNoEntry: false })?.isFile())
            : path;
        if (!entry) continue;
        if (!statSync(entry, { throwIfNoEntry: false })?.isFile()) {
          throw new Error(`Extension entry point "${entry}" is not a regular file.`);
        }
        entries.push(entry);
      }
      if (!entries.length) throw new Error("Source was missing or contained no enabled extension entry points.");
      for (const entry of entries) paths.add(entry);
    } catch (error) {
      signal?.throwIfAborted();
      throw new Error(`Agent "${agent.name}" requires extension source "${source}": ${(error as Error).message}`, {
        cause: error,
      });
    }
  }
  return [...paths];
}
