import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { DEFAULT_CONFIG, loadConfig } from "../src/config.js";
import { delegationHome, globalAgentsDir, textOf } from "./support/delegation.js";
import { interactiveContext, liveChildren, loadFromPi } from "./support/inspection.js";
import { settingsHome } from "./support/settings.js";
import { writeFileIn } from "./support/temp-dir.js";

const root = join(import.meta.dirname, "..");
const readme = readFileSync(join(root, "README.md"), "utf8").replaceAll("\r\n", "\n");
/** Each starts with the text of its heading. */
const sections = readme.split(/^#{2,} /m).slice(1);
const headings = sections.map((section) => section.split("\n")[0]!);
const examplesIn = (text: string, language: string) =>
  [...text.matchAll(new RegExp(`^\`\`\`${language}\\n([^]*?)^\`\`\``, "gm"))].map(([, example]) => example!);

/** The first bytes of each kind of file, in Latin-1. */
const SIGNATURES = { png: "\x89PNG\r\n\x1a\n", gif: "GIF89a" };
const contentOf = (file: string) => (existsSync(file) ? readFileSync(file, "latin1") : "");
const imagesIn = (text: string) =>
  [...text.matchAll(/!\[([^\]]+)\]\((?!https?:)([^)\s]+)\)/g)].map(([, description, path]) => ({
    description: description!,
    file: join(root, path!),
  }));

it("leads with an animation, before its first section", () => {
  const [lead] = imagesIn(readme.split(/^## /m)[0]!);
  const animation = contentOf(lead?.file ?? "");

  expect(animation.slice(0, 6)).toBe(SIGNATURES.gif);
  const frames = animation.split("\x21\xf9\x04").length - 1;
  expect(frames).toBeGreaterThan(1);
});

it.each([/\bboard\b/i, /\blist\b/i, /\binspector\b/i, /\bsettings\b/i])(
  "shows a screenshot described as %s",
  (surface) => {
    const shown = imagesIn(readme).filter(({ description }) => surface.test(description));

    expect(shown.length).toBeGreaterThan(0);
    expect(shown.filter(({ file }) => !contentOf(file).startsWith(SIGNATURES.png))).toEqual([]);
  },
);

it("has a heading for each topic that a user looks up", () => {
  const topics = [
    /install/i,
    /quick start/i,
    /inspect|everyday|usage/i,
    /keyboard|controls|keys/i,
    /config|settings/i,
    /privacy/i,
    /retention/i,
    /troubleshooting/i,
  ];

  expect(topics.filter((topic) => !headings.some((heading) => topic.test(heading)))).toEqual([]);
});

it("has a quick start whose agent replies with whatever model the user has", async () => {
  const quickStart = sections.find((section) => /^.*quick start/i.test(section)) ?? "";
  const [agent = ""] = examplesIn(quickStart, "markdown");
  const name = /^name: (\S+)$/m.exec(agent)?.[1];
  expect(name).toBeDefined();
  expect(agent).not.toMatch(/^model:/m);
  const home = await delegationHome({ subagentExecution: "foreground" });
  await writeFileIn(globalAgentsDir(home), `${name}.md`, agent);
  await liveChildren({ released: true });
  const pi = await loadFromPi(home);

  const result = await pi.execute({ agent: name, task: "Review auth" }, interactiveContext(home.cwd));

  expect(textOf(result)).toBe("Final notes for Review auth");
});

it("gives an example of the settings file that names every setting and is accepted", async () => {
  const examples = examplesIn(readme, "json").map((example) => JSON.parse(example));
  const settings = examples.find((example) => "maxConcurrency" in example);

  await expect(loadConfig(await settingsHome(settings))).resolves.toMatchObject(settings);
  expect(Object.keys(settings)).toEqual(expect.arrayContaining(Object.keys(DEFAULT_CONFIG)));
  expect(Object.keys(settings.history).toSorted()).toEqual(Object.keys(DEFAULT_CONFIG.history).toSorted());
});

it("names both ways to open the settings", () => {
  const ways = [/`\/taskcrew settings`/, /^\| S +\|.*\bsettings\b/im];

  expect(ways.filter((way) => !way.test(readme))).toEqual([]);
});
