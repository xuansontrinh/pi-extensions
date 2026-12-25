import { writeFileSync } from "node:fs";
import { join } from "node:path";
import instructionReceiver from "../../src/instruction-receiver.ts";

export default function (pi) {
  instructionReceiver({
    ...pi,
    on(event, handler) {
      if (event !== "before_agent_start") return pi.on(event, handler);
      pi.on(event, (prompt, ctx) =>
        handler(
          new Proxy(prompt, {
            get(target, key, receiver) {
              if (key === "systemPrompt" || key === "systemPromptOptions") {
                writeFileSync(join(ctx.cwd, "system-prompt-failed"), "");
                throw new Error("Deliberately failed to install the system prompt");
              }
              return Reflect.get(target, key, receiver);
            },
          }),
          ctx,
        ),
      );
    },
  });
}
