import { describe, expect, it } from "vitest";
import { createInspector } from "../src/inspector.js";
import { KEYS, NOW, plain, taskView } from "./support/inspection.js";

describe("full layout", () => {
  it.each([64, 80])("gives access to all metadata next to a long model identifier at %i columns", (width) => {
    const inspector = createInspector({ now: () => NOW, height: 18, onClose: () => undefined });
    const model = `provider/${"long-model-name-".repeat(8)}end`;
    inspector.update(
      taskView({
        startedAt: NOW - 12_000,
        model,
        thinkingLevel: "high",
        usage: { input: 1234, output: 567, cacheRead: 45_000, cacheWrite: 2048, cost: 0.0421, turns: 3 },
        output: "Reading the diff",
      }),
    );

    const first = plain(inspector.render(width));
    expect(first).toContain("Reading the diff");
    expect(first).toContain("Switch task");
    const scrolled = Array.from({ length: 20 }, () => {
      inspector.handleInput(KEYS.pageUp);
      return plain(inspector.render(width));
    });
    const accessible = [first, ...scrolled].join("\n").replace(/\s/g, "");

    expect(accessible).toContain(model);
    for (const value of [
      /12s/,
      /high/,
      /1\.2k|1,?234/,
      /567/,
      /45(\.0)?k|45,?000/,
      /(?<!\.)2(\.0)?k|2,?048/,
      /\$0\.04/,
    ]) {
      expect(accessible).toMatch(value);
    }
  });
});

describe("one long wrapped line whose start is cut off as it grows", () => {
  const words = Array.from({ length: 4000 }, (_, index) => `\x1b[31mword${10_000 + index}\x1b[0m `);
  const line = words.join("");
  const window = (end: number) => line.slice(end - 50_000, end);

  it.each([
    ["full", 80, 18, "Switch task"],
    ["compact", 40, 10, "↑↓ Select"],
  ])(
    "keeps the text being read in place, then follows new text at the bottom, in the %s layout",
    (_, width, height, hint) => {
      const inspector = createInspector({ now: () => NOW, height, onClose: () => undefined });
      const shown = () => {
        const screen = plain(inspector.render(width));
        expect(screen).toContain(hint);
        return screen.split("\n").filter((row) => /word\d/.test(row));
      };
      const write = (end: number) => inspector.update(taskView({ output: window(end) }));
      const start = 60_000;
      write(start);
      shown();
      for (let press = 0; press < 3; press++) inspector.handleInput(KEYS.pageUp);
      const reading = shown()[0]!.match(/word\d{5}/)![0];

      // Two words' worth of single characters, so the cut falls on every part of an escape sequence.
      for (let end = start + 1; end <= start + 2 * words[0]!.length; end++) {
        write(end);
        expect(shown()[0]).toContain(reading);
      }

      for (let press = 0; press < 10; press++) inspector.handleInput(KEYS.pageDown);
      write(line.length);
      expect(shown().at(-1)).toContain("word13999");
    },
  );
});
