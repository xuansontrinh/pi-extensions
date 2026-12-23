import { writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { setTimeout as sleep } from "node:timers/promises";

const [role, dir, pi] = process.argv.slice(2);

// The sources import each other as .js, which only Pi's loader and Vitest map to the .ts files.
registerHooks({
  resolve(specifier, context, next) {
    if (!specifier.startsWith(".") || !context.parentURL?.endsWith(".ts")) return next(specifier, context);
    if (role === "recover-until-first-removal" && specifier.endsWith("/windows-scratch-steps.js"))
      return next(new URL("./interrupted-scratch-steps.mjs", import.meta.url).href, context);
    return next(specifier.replace(/\.js$/, ".ts"), context);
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
