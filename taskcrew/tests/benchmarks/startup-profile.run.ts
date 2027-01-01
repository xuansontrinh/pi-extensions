import { it } from "vitest";
import { profileStartup } from "./startup-profile.js";

it("profiles fresh Pi CLI children with scripted replies", async () => {
  const report = await profileStartup({ samples: 5 });
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  if (report.results.some(({ status }) => status !== "success"))
    throw new Error("Startup profile contains invalid samples");
}, 0);
