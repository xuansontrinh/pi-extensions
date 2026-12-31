import { expect, it, vi } from "vitest";
import { measure, summarize } from "./benchmarks/measure.js";

it.each([9, NaN, Infinity])("rejects an invalid elapsed time from a clock ending at %s", async (end) => {
  const now = vi.fn(() => end).mockReturnValueOnce(10);

  await expect(measure(() => {}, now)).rejects.toThrow(RangeError);
});

it("keeps the median finite when the middle timings would overflow their sum", () => {
  const samples = [Number.MAX_VALUE, Number.MAX_VALUE];

  expect(summarize(samples).median).toBe(Number.MAX_VALUE);
});

it("does not summarize an empty set of timings", () => {
  expect(() => summarize([])).toThrow(RangeError);
});
