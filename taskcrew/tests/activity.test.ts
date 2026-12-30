import { expect, it, vi } from "vitest";
import { argumentsText, describeTool } from "../src/activity.js";
import type { ToolProgress } from "../src/tool.js";
import { ENTER, inspectTasks, progressOf, toolEnd, toolStart } from "./support/activity.js";
import type { ToolResult } from "./support/delegation.js";
import { patient, runningReviews, taskView } from "./support/inspection.js";
import { boardRows, taskBlocks } from "./support/layout.js";

const bash = (command: string) => describeTool("bash", { command });
const powershell = (command: string) => describeTool("powershell", { command });

it.each([
  ["cat 'my notes.md'", "Read my notes.md"],
  ["head -n 20 src/a.ts", "Read a.ts"],
  ["cat a.ts b.ts", "Read files"],
  ["rm -rf dist/*.js", "Delete files"],
  ["mv src/old.ts src/new.ts", "Move old.ts"],
  ["cp -t backup a.ts", "Copy files"],
  ["git -C packages/app --no-pager diff --stat", "View Git diff"],
  ["npm --workspace app run lint:fix", "Run script lint:fix"],
  ["npx --yes vitest@4 run", "Run tests"],
  ["./gradlew clean :app:test --tests SessionTest", "Run tests"],
  ["mvn -pl core clean package", "Run build"],
  ["make -j8", "Run build"],
  ["make -C native deploy", "Run target deploy"],
  ["yarn", "Install dependencies"],
  ["git diff | head -50", "View Git diff"],
  ["cd taskcrew && npm test", "Run tests"],
  ["cd taskcrew && git diff | head -50", "View Git diff"],
  ["npm test | tail -n 20", "Run tests"],
  ['rg -n "pattern" src | head', "Search files"],
  ['rg -n "npm test | tee a.log" src', "Search files"],
  ["grep -rn 'a && b; c' src | head -5", "Search files"],
  ["sed -n '1,80p' src/config.ts", "Read config.ts"],
  ["wc -l src/config.ts", "Count lines in config.ts"],
  ['node -e "console.log(1 | 2)"', "Run Node.js"],
])("describes the Bash command %j as %j", (command, label) => {
  expect(bash(command)).toBe(label);
});

it.each([
  ["an option before the subcommand that is not known", "npm --registry test"],
  ["goals that disagree", "gradle build test"],
  ["several targets", "make clean deploy"],
  ["a compiler that may write files", "npx tsc -p ."],
  ["a request for help", "cargo build --help"],
  ["a search that deletes what it finds", "find . -name '*.log' -delete"],
  ["a variable in the place of the file", 'cat "$FILE"'],
  ["an environment variable before the program", "CI=1 npm test"],
  ["a quote that is not closed", "cat 'a.ts"],
  ["no command", " "],
  ["a name that every object has", "constructor"],
  ["an edit in place", "sed -i 's/a/b/' src/config.ts"],
  ["a script that writes to another file", "sed -n '1,80w copy.ts' src/config.ts"],
])("does not describe a command with %s", (_what, command) => {
  expect(bash(command)).toBeUndefined();
});

const WITHOUT_ACTION = {
  bash: [
    "npx vitest list",
    "npx vitest --mergeReports=reports",
    "npx jest --listTests",
    "npm test -- --listTests",
    "npm test -- --list",
    "npm --prefix subagents test -- --list-tags",
    "npm test -- --listTags=json",
    "npm test -- --clearCache",
    "npm t -- --clear-cache",
    "pnpm test --mergeReports=reports",
    "yarn test --merge-reports reports",
    "npm test -- --list-reporters",
    "npm test -- --reset-cache",
    "npx vitest complete bash",
    "npx vitest --clear-cache",
    "npx playwright test --list",
    "npx mocha --dry-run",
    "pytest --collect-only",
    "python -m pytest --co -q",
    "uv run pytest --fixtures",
    "cargo test --no-run",
    "cargo test -- --list",
    "go test -list . ./...",
    "go test -test.list . ./...",
    "go test --test.list=. ./...",
    "go test -c ./cmd/app",
    "go build -n ./...",
    "dotnet test --list-tests",
    "dotnet test -getProperty:OutputPath",
    "dotnet build --getProperty:TargetFramework",
    "dotnet restore -getItem:PackageReference",
    "dotnet test -t",
    "dotnet test -target:Build",
    "dotnet build -t:Clean",
    "dotnet build --target:Publish",
    "dotnet restore -t:Build",
    "msbuild /t:Restore",
    "msbuild App.sln '/t:Clean;Build'",
    "msbuild App.sln /t:Build /t:Clean",
    "ctest -N",
    "ctest --show-only=json-v1",
    "swift test list",
    "vendor/bin/phpunit --list-tests-xml tests.xml",
    "bundle exec rspec --dry-run",
    "./gradlew test -m",
    "mvn test -DskipTests",
    "make -n",
    "cargo build -h",
    "npm install --dry-run",
    "npm install --package-lock-only",
    "pip install --dry-run -r requirements.txt",
    "npx prettier --check src",
    "black --diff src",
    "cargo fmt -- --check",
    "gofmt -l .",
    "npx eslint --print-config a.js",
    "rubocop -L",
    "git clean -nd",
    "git push --dry-run",
    "rg -h",
  ],
  powershell: [
    "npx.cmd vitest list",
    "dotnet.exe test --list-tests",
    "Remove-Item -Path foo -WhatIf",
    "del foo -wi",
    "Move-Item a.ts b.ts -whatif",
    "Set-Content a.ts text -WhatIf",
    "New-Item -?",
    "msbuild.exe App.sln /?",
    "npm.cmd test -- --list-tags",
    "dotnet build -getItem:Compile",
    "MSBuild.exe App.csproj /getProperty:TargetFramework",
    "MSBuild.exe App.csproj -GETITEM:Compile",
    "MSBuild.exe App.csproj /getTargetResult:GetTargetPath",
    "MSBuild.exe App.csproj /ts",
    "MSBuild.exe App.csproj /pp:out.xml",
    "MSBuild.exe App.csproj /question",
    "MSBuild.exe /ver",
    "MSBuild.exe App.sln /t:Clean",
    "MSBuild.exe App.sln -TARGET:Restore",
    "MSBuild.exe App.sln '/t:Build;Deploy'",
    "dotnet.exe build -t:Clean",
  ],
};
const commandsWithoutAction = Object.entries(WITHOUT_ACTION).flatMap(([tool, commands]) =>
  commands.map((command) => [tool, command] as const),
);

it.each(commandsWithoutAction)("shows only the name of a %s call on both surfaces for %j", (tool, command) => {
  const view = taskView({ title: "Token expiry", ...progressOf(toolStart("a", tool, { command })) });

  expect(taskBlocks(boardRows([view]))).toEqual([
    [expect.stringMatching(new RegExp(` Crew scout — Token expiry +▶ ${tool} +1 call$`))],
  ]);
  expect(inspectTasks([view]).screen()).toMatch(new RegExp(`^› 1\\. ▸ ▶ ${tool} *$`, "m"));
});

it.each([
  ["npx vitest run list-view", "Run tests"],
  ["npm test -- src/list.test.ts --reporter=dot", "Run tests"],
  ["go test -v -count=1 ./...", "Run tests"],
  ["go test -test.run=List ./...", "Run tests"],
  ["dotnet test App.sln -v q", "Run tests"],
  ["dotnet build App.sln -p:Version=1.2 --version-suffix beta", "Run build"],
  ["msbuild App.sln /p:Configuration=Release /m", "Run build"],
  ["msbuild App.sln /t:Rebuild", "Run build"],
  ["dotnet build App.sln -target:Build -tl:off", "Run build"],
  ["ctest -V", "Run tests"],
  ["mvn package -DskipTests", "Run build"],
  ["gofmt -l -w .", "Run formatter"],
  ["ls -h", "List files"],
  ["rg --files src", "List files"],
  ["git log -n 5", "Git log"],
  ["git push --no-verify", "Git push"],
])("still describes %j as %j", (command, label) => {
  expect(bash(command)).toBe(label);
});

it("reads backslashes as part of a path in PowerShell only", () => {
  expect(powershell("Get-Content -Path 'C:\\my work\\a.ts' -Tail 5")).toBe("Read a.ts");
  expect(powershell("Remove-Item -Recurse C:\\work\\dist")).toBe("Delete files");
  expect(bash("cat C:\\work\\a.ts")).toBeUndefined();
});

it("ignores the case of PowerShell names, but not of Bash names", () => {
  expect(powershell("NPM.CMD test")).toBe("Run tests");
  expect(bash("NPM test")).toBeUndefined();
});

it("describes a command when its call is observed, not again for each drawing", () => {
  const command = "git diff | head -50";
  const [observed] = progressOf(toolStart("a", "bash", { command })).tools;
  expect(observed).toMatchObject({ label: "View Git diff", args: `command: ${command}` });
  const { label: _label, ...unlabeled } = observed!;

  const blocks = taskBlocks(boardRows([taskView({ tools: [unlabeled] })]));

  expect(blocks).toEqual([[expect.stringMatching(/ ▶ bash +1 call$/)]]);
});

it("puts each argument on its own line, with texts as they are", () => {
  const args = { path: "a.ts", limit: 5, content: "one\ntwo" };

  expect(argumentsText(args)).toBe("path: a.ts\nlimit: 5\ncontent: one\ntwo");
  expect(argumentsText({})).toBe("");
  expect(argumentsText(undefined)).toBe("");
});

it("keeps only the start of very long arguments and results", () => {
  const long = "x".repeat(50_000);

  const [tool] = progressOf(toolStart("a", "write", { content: long }), toolEnd("a", "write", long)).tools;

  for (const text of [tool?.args, tool?.result]) {
    expect(text!.length).toBeLessThan(21_000);
    expect(text).toMatch(/x\n… \(the rest was not kept\)$/);
  }
});

it("keeps the number of each call when a finished one is dropped before one that still runs", () => {
  const finished = Array.from({ length: 51 }, () => [toolStart("a", "read"), toolEnd("a", "read")]).flat();

  const { tools } = progressOf(toolStart("slow", "bash"), ...finished);

  expect(tools).toHaveLength(51);
  expect(tools.slice(0, 2)).toEqual([
    { name: "bash", state: "running" },
    { name: "read", state: "done", number: 3 },
  ]);
});

it("shows an image in a result as a placeholder", () => {
  const content = [{ type: "image", data: "AAAA", mimeType: "image/png" }];
  const records = [toolStart("a", "read"), { ...toolEnd("a", "read"), result: { content } }];

  expect(inspectTasks([taskView(progressOf(...records))]).press(ENTER)).toContain("[image]");
});

it("reports the arguments and time of a call to the inspector only, not in the updates of the parent", async () => {
  const updates: ToolResult[] = [];
  const { pi, home } = await runningReviews((update) => updates.push(update));
  const inspector = await pi.openInspector(home);
  await inspector.view();
  inspector.press(ENTER);
  await vi.waitFor(() => expect(inspector.screen()).toContain("grep"), patient);
  await vi.waitFor(() => expect(JSON.stringify(updates)).toContain("grep"), patient);
  inspector.press(ENTER);

  expect(inspector.screen()).toContain("TODO");
  expect(inspector.screen()).toMatch(/^› 1\. ▾ ▶ grep +\d+s *$/m);
  expect(JSON.stringify(updates)).not.toContain("TODO");
  const reported = updates.flatMap(({ details }) => (details as ToolProgress["details"]).tasks);
  for (const tool of reported.flatMap(({ tools }) => tools)) expect(Object.keys(tool)).toEqual(["name", "state"]);
}, 20_000);
