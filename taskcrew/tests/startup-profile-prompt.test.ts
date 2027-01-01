import { expect, it } from "vitest";
import { profileStartup } from "./benchmarks/startup-profile.js";
import { scriptedSample } from "./support/startup-profile-samples.js";

it("rejects a whitespace-only prompt even when no markers are expected", async () => {
  const { results } = await profileStartup({
    samples: 1,
    runSample: async (variant) => {
      const sample = scriptedSample(variant);
      return variant === "startup" ? { ...sample, systemPrompt: " \n\t" } : sample;
    },
  });

  expect(results).toContainEqual({ scenario: "startup", index: 0, status: "failed", reason: "invalid-outcome" });
});
