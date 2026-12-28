import { describe, expect, it } from "vitest";
import { renderLive, type TaskView } from "../src/renderer.js";
import { ENTER, inspectTasks, progressOf, toolEnd, toolStart } from "./support/activity.js";
import { NOW, plain, taskView } from "./support/inspection.js";

const surfaces = {
  board: (...records: unknown[]) =>
    plain(renderLive([taskView(progressOf(...records))], { now: NOW, rows: 10, width: 120 })),
  /** Without the rows that are there anyway, because the key hints can hold the same words as an action. */
  inspector(...records: unknown[]) {
    const rowsWith = (view: TaskView) => inspectTasks([view]).screen().split("\n");
    const idle = rowsWith(taskView());
    return rowsWith(taskView(progressOf(...records)))
      .filter((row) => !idle.includes(row))
      .join("\n");
  },
};

const ACTIONS = {
  tests: /\btests?\b/i,
  build: /\bbuild/i,
  types: /\btype.?check/i,
  lint: /\blint/i,
  format: /\bformat/i,
  install: /\binstall/i,
  list: /\blist/i,
  search: /\bsearch/i,
  location: /\b(?:directory|folder|location)\b/i,
  file: /\bsession\.ts\b/,
  diff: /\bView Git diff\b/,
  lines: /\bCount lines in session\.ts\b/,
  node: /\bRun Node\.js/,
};

const recognized: [tool: string, action: keyof typeof ACTIONS, commands: string[]][] = [
  [
    "bash",
    "tests",
    [
      "npm test",
      "npm test -- --token=hunter2",
      "npm --prefix subagents test",
      "npx vitest run src/session",
      "python -m pytest checks -q",
      "cargo test --workspace",
      "go test ./...",
      "mvn -q test",
      "./gradlew test --info",
      "dotnet test App.sln",
      "bundle exec rspec spec/models",
      "vendor/bin/phpunit checks",
      "swift test --parallel",
      "ctest --output-on-failure",
      "cd /work/app && npm test -- --token=hunter2",
      "npm test -- --token=hunter2 | tail -n 20",
    ],
  ],
  [
    "bash",
    "build",
    [
      "cargo build --release",
      "go build ./cmd/app",
      "gradle build --info",
      "dotnet build App.sln",
      "swift build -c release",
      "cmake --build out",
    ],
  ],
  ["bash", "types", ["npx tsc --noEmit -p .", "mypy src"]],
  ["bash", "lint", ["npx eslint src", "ruff check src", "cargo clippy --all-targets", "rubocop app"]],
  ["bash", "format", ["npx prettier --write src", "black src", "cargo fmt --all", "gofmt -w main.go"]],
  [
    "bash",
    "install",
    [
      "npm ci --ignore-scripts",
      "pnpm install --frozen-lockfile",
      "pip install -r requirements.txt",
      "bundle install --jobs 4",
      "composer install --no-dev",
    ],
  ],
  ["bash", "list", ["ls -la src"]],
  ["bash", "search", ["grep -rn hunter2 src", 'rg -n "hunter2 | sh" src | head']],
  ["bash", "location", ["pwd"]],
  ["bash", "file", ["cat /work/src/session.ts", "sed -n '1,80p' /work/src/session.ts"]],
  ["bash", "diff", ["git diff --stat | head -50"]],
  ["bash", "lines", ["wc -l /work/src/session.ts"]],
  ["bash", "node", ['node -e "console.log(hunter2)"']],
  ["powershell", "tests", ["npm.cmd test -- --token=hunter2", "C:\\tools\\dotnet.exe test App.sln"]],
  ["powershell", "build", ["dotnet.exe build App.sln"]],
  ["powershell", "list", ["Get-ChildItem src", "get-childitem -Recurse src"]],
  ["powershell", "search", ["Select-String -Pattern hunter2 -Path app.log"]],
  ["powershell", "location", ["Get-Location"]],
  ["powershell", "file", ["Get-Content C:\\work\\src\\session.ts", "GET-CONTENT C:\\work\\src\\session.ts"]],
];
const commandCases = recognized.flatMap(([tool, action, commands]) =>
  commands.map((command) => [tool, command, action] as const),
);

describe.each(Object.entries(surfaces))("the activity on the %s", (_surface, show) => {
  it.each([
    ["read", { path: "/work/src/session.ts", offset: 4711 }, ["/work", "4711"]],
    ["read", { path: "C:\\work\\src\\session.ts" }, ["C:", "work"]],
    ["edit", { path: "/work/session.ts", edits: [{ oldText: "before", newText: "after" }] }, ["before", "after"]],
    ["write", { path: "session.ts", content: "export const secret" }, ["export const"]],
  ])("names only the file of a running %s call with %j", (name, args, hidden) => {
    const shown = show(toolStart("call-1", name, args));

    expect(shown).toContain("session.ts");
    for (const text of hidden) expect(shown).not.toContain(text);
  });

  it.each(commandCases)("labels the %s command %j as %s, without its options and paths", (tool, command, action) => {
    const shown = show(toolStart("call-1", tool, { command }));

    expect(shown).toMatch(ACTIONS[action]);
    expect(shown).not.toMatch(/hunter2| --?[a-zA-Z]|App\.sln|[\\/](?:work|tools|bin)\b/);
  });

  it.each(["status --short", "diff HEAD~1", "log --oneline"])("names only the operation of git %s", (args) => {
    const shown = show(toolStart("call-1", "bash", { command: `git ${args}` }));

    expect(shown).toMatch(new RegExp(`\\bgit ${args.split(" ")[0]}\\b`, "i"));
    expect(shown).not.toMatch(/--short|HEAD|--oneline/);
  });

  it.each(["release", "check-units"])("calls the script %s of a project a script instead of guessing", (script) => {
    const shown = show(toolStart("call-1", "bash", { command: `npm run ${script} -- --token=hunter2` }));

    expect(shown).toMatch(/\bscript\b/i);
    expect(shown).toContain(script);
    expect(shown).not.toMatch(/token|hunter2|\btests?\b/i);
  });

  it.each([
    ["bash", "make -j 4"],
    ["bash", "ninja -j 8"],
    ["bash", "ninja -C out -j 8"],
    ["bash", "ninja -k 0"],
    ["bash", "just -j 4"],
    ["bash", "rake -j 4"],
    ["powershell", "make.exe -j 4"],
    ["powershell", "ninja.exe -j 8"],
  ])("does not take an option value for a target in the %s command %j", (tool, command) => {
    const shown = show(toolStart("call-1", tool, { command }));

    expect(shown).toMatch(new RegExp(`${ACTIONS.build.source}|\\b${tool}\\b`, "i"));
    expect(shown).not.toMatch(/\btarget\b|\b[048]\b/i);
  });

  it.each([
    ["bash", { command: "npm test && ./publish.sh production" }],
    ["bash", { command: "npm test; ./publish.sh production" }],
    ["bash", { command: "npm test\n./publish.sh production" }],
    ["bash", { command: "npm test | tee production.log" }],
    ["bash", { command: "npm test $(./publish.sh production)" }],
    ["bash", { command: "npm test || ./publish.sh production" }],
    ["bash", { command: "cd app && npm test && ./publish.sh production" }],
    ["bash", { command: 'cd "$(./publish.sh production)" && npm test' }],
    ["bash", { command: "npm test | sh" }],
    ["bash", { command: "npm test | (" }],
    ["bash", { command: "git diff | head -50 > production.diff" }],
    ["bash", { command: "rg test <(./publish.sh production)" }],
    ["bash", { command: "echo 'npm test' > production.log" }],
    ["bash", { command: "./publish.sh production --test" }],
    ["bash", { command: "cargo run -- test production" }],
    ["powershell", { command: "npm test; .\\publish.ps1 production" }],
    ["powershell", { command: "Get-Content production.log | Remove-Item" }],
    ["powershell", { command: "npm test | Select-Object -First 50" }],
    ["powershell", { command: "Write-Output 'npm test'" }],
    ["release_service", { path: "/work/production.yaml", command: "npm test" }],
    ["read", { path: 4711 }],
    ["read", null],
  ])("shows only the name and state of an unclear %s call with %j, unlike a plain test run", (name, args) => {
    expect(show(toolStart("call-1", "bash", { command: "npm test" }))).toMatch(ACTIONS.tests);
    const shown = show(toolStart("call-1", name, args));

    expect(shown).toMatch(new RegExp(`\\b${name}\\b.*(?:…|running)|(?:▶|…|running).*\\b${name}\\b`));
    expect(shown).not.toMatch(/\btest|publish|production|echo|npm|Write-|Remove-|4711|undefined|null|\[object/i);
  });
});

it.each([
  ["succeeded", false, /release_service.*(?:✓|done)|(?:✓|done).*release_service/],
  ["failed", true, /release_service.*(?:✗|failed)|(?:✗|failed).*release_service/],
])(
  "the inspector shows the name and state of an unknown tool that %s, and the rest only after Enter",
  (...testCase) => {
    const [, isError, expected] = testCase;
    const progress = progressOf(
      toolStart("call-1", "release_service", { target: "production" }),
      toolEnd("call-1", "release_service", "rolled out", isError),
    );
    const { screen, press } = inspectTasks([taskView(progress)]);

    expect(screen()).toMatch(expected);
    expect(screen()).not.toMatch(/production|rolled out/);
    expect(press(ENTER)).toMatch(/production[^]*rolled out/);
  },
);
