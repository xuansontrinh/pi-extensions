import { execFileSync, execSync } from "node:child_process";
import { readFile, realpath, rename } from "node:fs/promises";
import type { RequestListener } from "node:http";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it, vi } from "vitest";
import { resolveAgentExtensions } from "../src/extensions.js";
import { delegationHome, globalAgentsDir, writeAgent, type Home } from "./support/delegation.js";
import { serveLoopback } from "./support/local-pi.js";
import { suiteTimeout } from "./support/ownership.js";
import { agent as sampleAgent } from "./support/run-agent.js";
import { writeFileIn } from "./support/temp-dir.js";

const extension = "export default () => {};";

async function resolveDeclared(home: Home, extensions: string[]): Promise<string[]> {
  const filePath = await writeAgent(globalAgentsDir(home), sampleAgent.name, [
    `extensions: ${JSON.stringify(extensions)}`,
  ]);
  const agent = { ...sampleAgent, filePath, extensions };
  return resolveAgentExtensions({ ...home, agent });
}

async function useRegistry(cwd: string, handler: RequestListener) {
  const url = await serveLoopback(handler);
  vi.stubEnv("PI_OFFLINE", undefined);
  vi.stubEnv("npm_config_registry", `${url}/`);
  vi.stubEnv("npm_config_cache", join(cwd, "npm-cache"));
  vi.stubEnv("npm_config_fetch_retries", "0");
  vi.stubEnv("npm_config_noproxy", "127.0.0.1");
  return url;
}

it("resolves absolute files and agent-relative Pi packages to only enabled extension entry points", async () => {
  const home = await delegationHome();
  vi.stubEnv("PI_OFFLINE", "1");
  const absolute = await writeFileIn(home.cwd, "one-off.ts", extension);
  const agentDir = globalAgentsDir(home);
  const pkg = join(agentDir, "guard-package");
  await writeFileIn(
    pkg,
    "package.json",
    JSON.stringify({
      name: "local-guard-package",
      pi: {
        extensions: ["hooks/*.ts", "!hooks/disabled.ts"],
        skills: ["resources/skills"],
        prompts: ["resources/prompts/*.md"],
        themes: ["resources/themes/*.json"],
      },
    }),
  );
  const enabled = await writeFileIn(pkg, "hooks/enabled.ts", extension);
  await writeFileIn(pkg, "hooks/disabled.ts", extension);
  await writeFileIn(pkg, "extensions/undeclared.ts", extension);
  await writeFileIn(pkg, "resources/skills/sample/SKILL.md", "---\nname: sample\ndescription: Package skill\n---\n");
  await writeFileIn(pkg, "resources/prompts/sample.md", "Sample package prompt\n");
  await writeFileIn(pkg, "resources/themes/sample.json", '{"name":"Sample theme"}');
  await writeFileIn(home.cwd, "guard-package/extensions/wrong-directory.ts", extension);
  await writeFileIn(home.agentDir, "extensions/user.ts", extension);

  const paths = await resolveDeclared(home, [absolute, "./guard-package"]);

  expect(paths).toHaveLength(2);
  expect(await Promise.all(paths.map((path) => realpath(path)))).toEqual(
    expect.arrayContaining(await Promise.all([realpath(absolute), realpath(enabled)])),
  );
});

it("installs npm and Git sources through Pi and reuses their cached entry points offline", suiteTimeout, async () => {
  const home = await delegationHome();
  const fixture = join(home.cwd, "package-fixture");
  const name = "pi-test-guard";
  const version = "1.0.0";
  await writeFileIn(fixture, "package.json", JSON.stringify({ name, version }));
  await writeFileIn(fixture, "extensions/npm.ts", extension);
  const archive = `${name}-${version}.tgz`;
  execSync("npm pack --offline --ignore-scripts", { cwd: fixture, stdio: "ignore", timeout: 10_000 });
  const tarball = await readFile(join(fixture, archive));
  const downloads: string[] = [];
  const registry = await useRegistry(home.cwd, (request, response) => {
    if (request.url === `/${name}`) {
      response.setHeader("Content-Type", "application/json");
      response.end(
        JSON.stringify({
          name,
          "dist-tags": { latest: version },
          versions: { [version]: { name, version, dist: { tarball: `${registry}/${archive}` } } },
        }),
      );
    } else if (request.url === `/${archive}`) {
      downloads.push(request.url);
      response.end(tarball);
    } else {
      response.writeHead(404).end();
    }
  });

  const repository = join(home.cwd, "git-fixture");
  await writeFileIn(repository, "extensions/git.ts", extension);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repository, stdio: "ignore", timeout: 10_000 });
  git("init");
  git("add", ".");
  git(
    "-c",
    "user.name=Pi Fixture",
    "-c",
    "user.email=pi@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-m",
    "Fixture",
  );
  git("tag", "v1");
  const remote = "forge.invalid/sample/guard";
  vi.stubEnv("GIT_ALLOW_PROTOCOL", "file");
  vi.stubEnv("GIT_CONFIG_COUNT", "1");
  vi.stubEnv("GIT_CONFIG_KEY_0", `url.${pathToFileURL(repository).href}.insteadOf`);
  vi.stubEnv("GIT_CONFIG_VALUE_0", `https://${remote}`);

  const sources = [`npm:${name}@${version}`, `git:${remote}@v1`];
  const paths = await resolveDeclared(home, sources);

  expect(paths).toHaveLength(2);
  expect(paths.every(isAbsolute)).toBe(true);
  expect(paths).toEqual(
    expect.arrayContaining([expect.stringMatching(/[\\/]npm\.ts$/), expect.stringMatching(/[\\/]git\.ts$/)]),
  );
  expect(await Promise.all(paths.map((path) => readFile(path, "utf8")))).toEqual([extension, extension]);
  expect(downloads).toContain(`/${archive}`);
  const downloadCount = downloads.length;

  await rename(repository, `${repository}-unavailable`);
  vi.stubEnv("PI_OFFLINE", "1");

  expect(await resolveDeclared(home, sources)).toEqual(paths);
  expect(downloads).toHaveLength(downloadCount);
});

it.each([
  { scenario: "is missing", source: "./not-present.ts" },
  { scenario: "has no enabled extensions", source: "./disabled-package" },
  { scenario: "is not cached in offline mode", source: "npm:pi-uncached-test-guard@1.2.3" },
])("fails resolution when a required source $scenario even if another source succeeds", async ({ source }) => {
  const home = await delegationHome();
  vi.stubEnv("PI_OFFLINE", "1");
  const agentDir = globalAgentsDir(home);
  const valid = await writeFileIn(agentDir, "valid.ts", extension);
  if (source === "./disabled-package") {
    await writeFileIn(agentDir, "disabled-package/extensions/disabled.ts", extension);
    await writeFileIn(
      agentDir,
      "disabled-package/package.json",
      JSON.stringify({
        name: "disabled-package",
        pi: { extensions: ["extensions/*.ts", "!extensions/disabled.ts"] },
      }),
    );
  }
  const resolution = resolveDeclared(home, [valid, source]);

  await expect(resolution).rejects.toThrow(source.replace(/^\.\//, ""));
});

it(
  "fails with the required npm source when its native installation fails after another source resolves",
  suiteTimeout,
  async () => {
    const home = await delegationHome();
    const valid = await writeFileIn(home.cwd, "valid.ts", extension);
    const name = "pi-test-unavailable-guard";
    const source = `npm:${name}@1.0.0`;
    const requested: string[] = [];
    await useRegistry(home.cwd, (request, response) => {
      requested.push(request.url ?? "");
      response.writeHead(404).end();
    });

    const resolution = resolveDeclared(home, [valid, source]);

    await expect(resolution).rejects.toThrow(source);
    await expect(resolution).rejects.toThrow(/install/i);
    expect(requested).toContain(`/${name}`);
  },
);
