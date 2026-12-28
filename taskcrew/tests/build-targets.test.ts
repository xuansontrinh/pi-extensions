import { expect, it } from "vitest";
import { describeTool } from "../src/activity.js";

it.each([
  ["make -j", "Run build"],
  ["make -j 4", "Run build"],
  ["ninja -j8", "Run build"],
  ["make -j 4 deploy", "Run target deploy"],
  ["make -j deploy", "Run target deploy"],
  ["make -C native -j 4 deploy", "Run target deploy"],
  ["ninja -k 0 -j 8 app", "Run target app"],
  ["just -j 4 deploy", "Run target deploy"],
  ["rake -s -j 4 deploy", "Run target deploy"],
])("describes %j as %j", (command, label) => {
  expect(describeTool("bash", { command })).toBe(label);
});

it.each([
  ["a value that is not a number", "rake -j deploy"],
  ["a value of an option that is not known", "make --jobs 4"],
  ["a load limit", "ninja -l 4"],
  ["an option that only shows the recipe", "just -s deploy"],
  ["a number of jobs after the target", "make deploy -j 4"],
])("does not describe a build with %s", (_what, command) => {
  expect(describeTool("bash", { command })).toBeUndefined();
});
