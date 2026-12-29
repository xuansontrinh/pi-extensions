import { existsSync, readFileSync } from "node:fs";
import { mkdir, symlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { discoverAndLoadExtensions } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { GROUP_ENTRY, OUTCOMES_ENTRY } from "../src/transcript.js";
import { delegationHome } from "./support/delegation.js";

const repository = join(import.meta.dirname, "..", "..");
const read = (path: string) => readFileSync(join(repository, path), "utf8");
const productDocs = ["taskcrew/README.md", "taskcrew/ARCHITECTURE.md"];
const docs = ["README.md", "ARCHITECTURE.md", ...productDocs];

describe("the package", () => {
  it("is the private pi-taskcrew in its manifest and lockfile", () => {
    const lockfile = JSON.parse(read("taskcrew/package-lock.json"));

    expect(JSON.parse(read("taskcrew/package.json"))).toMatchObject({ name: "pi-taskcrew", private: true });
    expect([lockfile.name, lockfile.packages[""].name]).toEqual(["pi-taskcrew", "pi-taskcrew"]);
  });

  it("leaves nothing to install or test at its former path", () => {
    expect(
      ["subagents/package.json", "subagents/index.ts"].filter((path) => existsSync(join(repository, path))),
    ).toEqual([]);
  });
});

describe("the documentation", () => {
  it.each(productDocs)("%s has TaskCrew in its title", (path) => {
    expect(read(path).split("\n")[0]).toMatch(/^# .*TaskCrew/);
  });

  it("lists TaskCrew in the collection", () => {
    expect(read("README.md")).toContain("[TaskCrew](taskcrew/)");
  });

  it.each(docs)("%s names only commands and files that exist", (path) => {
    const text = read(path);
    const linked = [...text.matchAll(/\]\((?!https?:|#)([^)#]+)/g)].map(([, target]) => join(dirname(path), target!));
    const packages = [...text.matchAll(/--prefix[ =]([\w./-]+)/g)].map(([, name]) => join(name!, "package.json"));
    const workflows = [...text.matchAll(/\.github\/workflows\/[\w-]+\.yml/g)].map(([file]) => file);
    const entries = [...text.matchAll(/\bpi -e ([\w./-]+)/g)].map(([, file]) => file!);

    const named = [...linked, ...packages, ...workflows, ...entries];
    expect(named.filter((file) => !existsSync(join(repository, file)))).toEqual([]);
    expect(text).not.toMatch(/(?<![\w.])\/subagents\b/);
  });

  it("gives an install link with which Pi finds the extension", async () => {
    const { cwd, agentDir } = await delegationHome();
    const [, source, target] = /ln -s "\$PWD\/([^"]+)" ~\/\.pi\/agent\/(\S+)/.exec(read("taskcrew/README.md")) ?? [];
    expect([source, target]).toEqual(["taskcrew", "extensions/taskcrew"]);
    await mkdir(join(agentDir, "extensions"));
    await symlink(join(repository, source!), join(agentDir, target!), "junction");

    const { extensions, errors } = await discoverAndLoadExtensions([], cwd, agentDir);

    expect(errors).toEqual([]);
    expect(extensions.map(({ commands, tools }) => [[...commands.keys()], [...tools.keys()]])).toEqual([
      [["taskcrew"], expect.arrayContaining(["subagent"])],
    ]);
  });
});

it("reads and writes saved conversations under the entry names of earlier versions", () => {
  expect([GROUP_ENTRY, OUTCOMES_ENTRY]).toEqual(["subagent-results", "subagent-outcomes"]);
});
