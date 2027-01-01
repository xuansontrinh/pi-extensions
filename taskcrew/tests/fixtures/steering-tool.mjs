import { access, appendFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

export default (pi) => {
  pi.on("session_start", async (_event, ctx) => {
    await appendFile(join(ctx.cwd, "steering-child.log"), `${process.pid}\n`);
  });
  pi.on("input", async ({ text, source, streamingBehavior }, ctx) => {
    if (!text.startsWith("Consume privately:") || source !== "rpc" || streamingBehavior !== "steer") return;
    await writeFile(join(ctx.cwd, "steering-consumed"), text);
    return { action: "handled" };
  });
  pi.registerTool({
    name: "read",
    label: "Hold current work",
    description: "Hold the current tool until the test releases it, or ask for an interactive dialog.",
    parameters: { type: "object", properties: { dialog: { type: "string" } } },
    async execute(_id, { dialog }, signal, _update, ctx) {
      if (dialog) await writeFile(join(ctx.cwd, "steering-dialog"), dialog);
      if (dialog === "confirm") await ctx.ui.confirm("Continue?", "The tool needs approval.");
      else if (dialog === "select") await ctx.ui.select("Choose", ["Continue", "Stop"]);
      else if (dialog === "input") await ctx.ui.input("Name?");
      else if (dialog === "editor") await ctx.ui.editor("Edit", "Draft");
      else {
        await writeFile(join(ctx.cwd, "steering-tool-started"), String(process.pid));
        while (
          !(await access(join(ctx.cwd, "steering-tool-release")).then(
            () => true,
            () => false,
          ))
        ) {
          await sleep(20, undefined, { signal });
        }
      }
      return { content: [{ type: "text", text: "The original tool finished." }] };
    },
  });
};
