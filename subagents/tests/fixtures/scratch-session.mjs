import { writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { setTimeout as sleep } from "node:timers/promises";
import { resolveTypeScriptImports } from "./resolve-typescript-imports.mjs";

const [role, dir, pi] = process.argv.slice(2);

registerHooks({
  resolve(specifier, context, next) {
    if (
      role === "recover-until-first-removal" &&
      specifier === "./windows-scratch-steps.js" &&
      context.parentURL?.endsWith(".ts")
    ) {
      return next(new URL("./interrupted-scratch-steps.mjs", import.meta.url).href, context);
    }
    return resolveTypeScriptImports(specifier, context, next);
  },
});

if (role === "run") {
  const { runAgent } = await import("../../src/runner.ts");
  const result = await runAgent({
    agent: { name: "a", description: "", instructions: "", source: "global", filePath: "/a.md" },
    task: "t",
    resolved: { model: undefined, thinkingLevel: undefined, tools: [] },
    cwd: dir,
    pi: JSON.parse(pi),
  });
  writeFileSync(`${dir}/result.json`, JSON.stringify(result));
} else if (role === "recover-until-first-removal") {
  const { reclaimCompilerScratch } = await import("../../src/windows-scratch.ts");
  for (;;) {
    await reclaimCompilerScratch();
    await sleep(250);
  }
}
