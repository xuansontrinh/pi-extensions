import { parse, type CommandNode, type PipelineNode, type Redirection, type Word, type WordPart } from "unbash";
import { isRecord } from "./events.js";

/** Says what a program does, given the words after its name, or nothing if they leave that unclear. */
type Describe = (args: string[]) => string | undefined;
type Action = string | Describe;
type Programs = Record<string, Action>;

const TESTS = "Run tests";
const BUILD = "Run build";
const TYPES = "Run type checker";
const LINT = "Run linter";
const FORMAT = "Run formatter";
const INSTALL = "Install dependencies";
const LIST = "List files";
const SEARCH = "Search files";
const LOCATION = "Show current directory";

const describe = (action: Action | undefined, args: string[]) => (typeof action === "function" ? action(args) : action);

const lookUp = (programs: Programs, name = "", args: string[] = []) =>
  describe(Object.hasOwn(programs, name) ? programs[name] : undefined, args);

const hasAny = (args: string[], words: string) =>
  args.some((word) => words.split(" ").includes(word.replace(/[=:].*$/, "")));

/** For a program that only lists, checks or prints something once it is given one of these words. */
const unless =
  (words: string, action: Action): Describe =>
  (args) =>
    hasAny(args, words) ? undefined : describe(action, args);

/** For a program that only checks or prints something until it is given one of these words. */
const onlyWith =
  (words: string, action: Action): Describe =>
  (args) =>
    hasAny(args, words) ? describe(action, args) : undefined;

const isOption = (word: string) => word.startsWith("-");

interface Options {
  flags?: string;
  /** Those that take the next word as their value. */
  values?: string;
}

/** What follows the leading options. Nothing if one is not known, because the next word could be its value. */
function afterOptions(args: string[], { flags = "", values = "" }: Options): string[] {
  let index = 0;
  for (; index < args.length && isOption(args[index]!); index++) {
    const option = args[index]!;
    if (values.split(" ").includes(option)) index++;
    else if (flags.split(" ").includes(option)) {
      // Some flags take a number if there is one, as in `make -j 4`.
      if (/^\d+$/.test(args[index + 1] ?? "")) index++;
    } else if (!option.includes("=")) return [];
  }
  return args.slice(index);
}

const subcommands =
  (programs: Programs, options: Options = {}): Describe =>
  (args) => {
    const [name, ...rest] = afterOptions(args, options);
    return lookUp(programs, name, rest);
  };

/** For build tools that take several goals, which have to agree on what they do. */
const goals =
  (programs: Programs, values: string): Describe =>
  (args) => {
    const names = args.filter((word, index) => !isOption(word) && !values.split(" ").includes(args[index - 1] ?? ""));
    const labels = new Set(
      names
        .map((name) => name.slice(name.lastIndexOf(":") + 1))
        .filter((name) => name !== "clean")
        .map((name) => lookUp(programs, name, args)),
    );
    return labels.size === 1 ? [...labels][0] : undefined;
  };

/** The project defines what these do, so only their name is certain. */
const named =
  (kind: string): Describe =>
  ([name = ""]) =>
    /^\w[\w:.-]*$/.test(name) ? `Run ${kind} ${name}` : undefined;

const targets =
  (options: Options, withoutTarget?: string): Describe =>
  (args) => {
    const words = afterOptions(args, options);
    if (words.length === 1) return named("target")(words);
    return /^(-j ?\d*)?$/.test(args.join(" ")) ? withoutTarget : undefined;
  };

const launcher =
  (options: Options = {}): Describe =>
  (args) => {
    const [name = "", ...rest] = afterOptions(args, options);
    // A package can come with a version, such as vitest@4.
    return describeProgram(name.replace(/(?<=.)@[\w.-]+$/, ""), rest, PROGRAMS);
  };

const packageRunner = launcher({ flags: "-y --yes --no-install --" });
const script = named("script");
const WITHOUT_TESTS = {
  vitest:
    "list collect init bench complete --standalone --mergeReports --merge-reports --clearCache --clear-cache " +
    "--listTags --list-tags -v",
  jest: "--clearCache --init -v",
  mocha: "init --list-interfaces --list-reporters -V",
  ava: "reset-cache --reset-cache",
  playwright: "--list",
};
/** The words after the name go to the test runner of the project, which can be any. */
const testScript = unless(Object.values(WITHOUT_TESTS).join(" "), TESTS);
const scripts = { test: testScript, run: script, "run-script": script, exec: packageRunner };
function packageManager(programs: Programs, options: Options): Describe {
  const describeManager = subcommands({ ...scripts, install: INSTALL, i: INSTALL, ...programs }, options);
  return (args) => {
    const label = describeManager(args);
    // These options can also come before the command.
    return label === INSTALL && hasAny(args, "--package-lock-only --lockfile-only") ? undefined : label;
  };
}
const typeCheck = unless("--listFilesOnly --init --all -v", (args) =>
  args.some((word) => /^--noemit$/i.test(word)) ? TYPES : undefined,
);
const gradle = unless(
  "-m --test-dry-run -v",
  goals(
    { test: TESTS, build: BUILD, assemble: BUILD, classes: BUILD },
    "-p --project-dir -x --exclude-task --tests -b -c -I",
  ),
);
const mavenTest = unless("-DskipTests -Dmaven.test.skip", TESTS);
const maven = unless(
  "-v",
  goals(
    { test: mavenTest, compile: BUILD, package: BUILD, verify: BUILD, install: BUILD },
    "-f --file -pl --projects -s --settings -P -rf -T",
  ),
);
const cargoTest = unless("--list --unit-graph", TESTS);
const cargoBuild = unless("--build-plan --unit-graph", BUILD);
/** Options with which MSBuild builds nothing, only prints a value or runs other targets. It ignores their case. */
const MSBUILD_OVERRIDE =
  /^(--?|\/)(get(property|item|targetresult)|targets?|ts?|preprocess|pp|question|q|version|ver|help|h)([:=]|$)/i;
/** For MSBuild and the dotnet commands that pass their options on to it. */
const unlessOverridden =
  (action: Action): Describe =>
  (args) =>
    args.some((word) => MSBUILD_OVERRIDE.test(word)) ? undefined : describe(action, args);
const msbuild: Describe = (args) =>
  unlessOverridden(BUILD)(args.filter((word) => !/^(--?|\/)t(arget)?[:=](re)?build$/i.test(word)));
const phpTests = unless(
  "--list-suites --list-groups --check-version --check-php-configuration --generate-configuration " +
    "--migrate-configuration --warm-coverage-cache --init",
  TESTS,
);
const python: Describe = ([option, ...rest]) => (option === "-m" ? launcher()(rest) : undefined);
const pip = subcommands({ install: INSTALL });

const gitOperations = (operations: string, describeOperation: (label: string) => Action): Programs =>
  Object.fromEntries(operations.split(" ").map((operation) => [operation, describeOperation(`Git ${operation}`)]));
const git: Programs = {
  ...gitOperations(
    "blame branch checkout cherry-pick clone commit describe fetch grep init log ls-files merge pull rebase " +
      "reflog remote reset restore rev-parse revert show stash status switch tag worktree",
    (label) => label,
  ),
  // For these, -n only previews the change, also among other letters, as in `git clean -nd`.
  ...gitOperations(
    "add clean mv push rm",
    (label) => (args) => (args.some((word) => /^-[a-zA-Z]*n/.test(word)) ? undefined : label),
  ),
  ...gitOperations("apply", (label) => unless("--check --stat --numstat --summary", label)),
  diff: unless("--output", "View Git diff"),
};

/** Add a program here to recognize it in Bash and in PowerShell. */
const PROGRAMS: Programs = {
  git: subcommands(git, { flags: "--no-pager -P", values: "-C -c" }),

  npm: packageManager(
    { t: testScript, ci: INSTALL },
    { flags: "-s --silent -ws --workspaces", values: "--prefix -C -w --workspace" },
  ),
  pnpm: packageManager(
    { dlx: packageRunner },
    { flags: "-r --recursive -w -s --silent", values: "-C --dir --filter -F" },
  ),
  yarn: (args) =>
    args.length === 0
      ? INSTALL
      : packageManager({ dlx: packageRunner }, { flags: "-s --silent", values: "--cwd" })(args),
  bun: packageManager({ x: packageRunner, build: BUILD }, { values: "--cwd" }),
  npx: packageRunner,
  bunx: packageRunner,
  deno: subcommands({
    test: TESTS,
    check: TYPES,
    lint: unless("--rules", LINT),
    fmt: unless("--check", FORMAT),
    task: script,
  }),
  vitest: unless(WITHOUT_TESTS.vitest, TESTS),
  jest: unless(WITHOUT_TESTS.jest, TESTS),
  mocha: unless(WITHOUT_TESTS.mocha, TESTS),
  ava: unless(WITHOUT_TESTS.ava, TESTS),
  playwright: subcommands({ test: unless(WITHOUT_TESTS.playwright, TESTS) }),
  tsc: typeCheck,
  "vue-tsc": typeCheck,
  eslint: unless("--print-config --inspect-config --env-info --init -v", LINT),
  oxlint: unless("--print-config --rules --init -V", LINT),
  stylelint: unless("--print-config -v", LINT),
  biome: subcommands({ check: LINT, lint: LINT, format: onlyWith("--write --fix", FORMAT) }),
  prettier: onlyWith("--write -w", FORMAT),
  vite: subcommands({ build: BUILD }),
  next: subcommands({ build: BUILD }),
  webpack: unless("serve init info configtest -v", BUILD),
  rollup: unless("-v", BUILD),

  python,
  python3: python,
  py: python,
  pytest: unless(
    "--co --fixtures --fixtures-per-test --funcargs --markers --setup-plan --setup-only --cache-show -V",
    TESTS,
  ),
  unittest: TESTS,
  mypy: unless("-V", TYPES),
  pyright: TYPES,
  ruff: subcommands({
    check: unless("--show-files --show-settings", LINT),
    format: unless("--check --diff", FORMAT),
  }),
  flake8: unless("--bug-report", LINT),
  pylint: unless(
    "--list-msgs --list-msgs-enabled --list-extensions --help-msg --generate-rcfile --generate-toml-config",
    LINT,
  ),
  black: unless("--check --diff", FORMAT),
  isort: unless("--check --check-only -c --diff --show-files --show-settings", FORMAT),
  pip,
  pip3: pip,
  uv: subcommands({ run: launcher(), sync: unless("--check", INSTALL), pip }),
  uvx: launcher(),
  poetry: subcommands({ run: launcher(), install: INSTALL }),
  pipenv: subcommands({ run: launcher(), install: INSTALL, sync: INSTALL }),

  cargo: subcommands({
    test: cargoTest,
    t: cargoTest,
    nextest: subcommands({ run: TESTS }),
    build: cargoBuild,
    b: cargoBuild,
    check: TYPES,
    clippy: unless("--explain", LINT),
    fmt: unless("--check", FORMAT),
    fetch: INSTALL,
  }),
  rustfmt: unless("--check --emit --print-config", FORMAT),

  go: unless(
    "-n --n",
    subcommands(
      { test: unless("-c --c -list --list -test.list --test.list", TESTS), build: BUILD, vet: LINT, fmt: FORMAT },
      { values: "-C" },
    ),
  ),
  gofmt: onlyWith("-w --w", FORMAT),
  goimports: onlyWith("-w --w", FORMAT),
  "golangci-lint": subcommands({ run: LINT, fmt: unless("-d --diff", FORMAT) }),

  mvn: maven,
  mvnw: maven,
  gradle,
  gradlew: gradle,
  ktlint: LINT,
  detekt: unless("-gc --generate-config", LINT),

  dotnet: subcommands({
    test: unlessOverridden(TESTS),
    build: msbuild,
    format: unless("--verify-no-changes", FORMAT),
    restore: unlessOverridden(INSTALL),
  }),
  msbuild,

  bundle: subcommands({ exec: launcher(), install: INSTALL }),
  rspec: unless("--init -v", TESTS),
  rubocop: unless("-L --list-target-files --show-cops --init -v -V", LINT),
  rails: subcommands({ test: TESTS }),
  rake: targets({ flags: "-s -B --silent", values: "-C -f -j" }),

  composer: subcommands({ install: unless("--download-only", INSTALL), run: script, "run-script": script }),
  phpunit: phpTests,
  pest: phpTests,
  phpcs: unless("-i -e --config-show --config-set", LINT),
  phpstan: subcommands({ analyse: LINT, analyze: LINT }),
  phpcbf: FORMAT,
  "php-cs-fixer": subcommands({ fix: FORMAT }),

  swift: subcommands({
    test: unless("list -l --show-bin-path --show-codecov-path --show-coverage-path", TESTS),
    build: unless("--show-bin-path --print-manifest-job-graph", BUILD),
    format: unless("lint", onlyWith("-i --in-place", FORMAT)),
  }),
  swiftlint: unless("rules reporters docs generate-docs version", LINT),
  swiftformat: unless("--lint --inferoptions --ruleinfo", FORMAT),

  ctest: unless("-N --show-only --print-labels", TESTS),
  cmake: unless("-n --just-print", (args) =>
    args[0] === "--build" && !args.some((word) => /^(-t|--target)\b/.test(word)) ? BUILD : undefined,
  ),
  make: targets({ flags: "-k -s -B -j --silent", values: "-C -f" }, BUILD),
  ninja: targets({ values: "-C -f -j -k" }, BUILD),
  just: targets({ values: "-f -j" }),
  "clang-tidy": unless(
    "--list-checks -list-checks --dump-config -dump-config --explain-config -explain-config --verify-config " +
      "-verify-config",
    LINT,
  ),
  cppcheck: unless("--errorlist --doc --check-config", LINT),
  "clang-format": unless("-n", onlyWith("-i", FORMAT)),
};

const baseName = (path: string) =>
  path
    .split(/[\\/]+/)
    .filter(Boolean)
    .at(-1) ?? path;

const onFiles = (verb: string, paths: string[]) =>
  `${verb} ${paths.length === 1 && !/[*?,]/.test(paths[0]!) ? baseName(paths[0]!) : "files"}`;

/** A number is the value of an option, such as in `mkdir -m 755`. */
const pathsIn = (args: string[]) => args.filter((word) => !isOption(word) && !/^\+?\d+$/.test(word));

const fileProgram =
  (verb: string): Describe =>
  (args) => {
    const paths = pathsIn(args);
    return paths.length > 0 ? onFiles(verb, paths) : undefined;
  };

const fromTo =
  (verb: string): Describe =>
  (args) => {
    const paths = pathsIn(args);
    // With a target option, the first path is not the one that is copied or moved.
    const isPlain = paths.length === 2 && !args.some((word) => /^(-\w*t|--target)/.test(word));
    return onFiles(verb, isPlain ? paths.slice(0, 1) : []);
  };

const read = fileProgram("Read");
/** The options of `head` and `tail` whose value can have a unit, such as in `head -c 1K`. */
const PART_OPTION = /^-(\w*[cns]|-(bytes|lines|sleep-interval))$/;
const readPart: Describe = (args) => read(args.filter((_word, index) => !PART_OPTION.test(args[index - 1] ?? "")));
/** Any other script or option could change a file. */
const onlyPrintsLines = ([option, script = "", ...files]: string[]) =>
  option === "-n" && /^[\d,$p; ]+$/.test(script) && !files.some(isOption);
const printLines: Describe = (args) => (onlyPrintsLines(args) ? read(args.slice(2)) : undefined);
const countLines: Describe = ([option, ...files]) =>
  option === "-l" && !files.some(isOption) ? fileProgram("Count lines in")(files) : undefined;
const ripgrep = unless("-h -V --type-list", (args) => (args.includes("--files") ? LIST : SEARCH));

const BASH_PROGRAMS: Programs = {
  ls: LIST,
  pwd: LOCATION,
  cat: read,
  head: readPart,
  tail: readPart,
  sed: printLines,
  wc: countLines,
  node: ([option]) => (option === "-e" || option === "--eval" ? "Run Node.js" : undefined),
  grep: SEARCH,
  egrep: SEARCH,
  fgrep: SEARCH,
  rg: ripgrep,
  find: (args) => (args.some((word) => /^-(delete|exec|ok|f(print|ls))/.test(word)) ? undefined : "Find files"),
  mkdir: fileProgram("Create"),
  rm: fileProgram("Delete"),
  cp: fromTo("Copy"),
  mv: fromTo("Move"),
};

/** Only the first word or a named path is certain to be one, because a switch looks like an option with a value. */
const cmdlet =
  (verb: string): Describe =>
  (args) => {
    // -WhatIf, which PowerShell also accepts shortened, only previews the change.
    if (args.some((word) => /^-(wi|wh\w*)$/i.test(word))) return undefined;
    const option = args.findIndex((word) => /^-(literal)?path$/i.test(word));
    const path = option >= 0 ? args[option + 1] : args[0];
    return onFiles(verb, path && !isOption(path) ? [path] : []);
  };

const CMDLETS: [names: string, action: Action][] = [
  ["get-childitem gci dir ls", LIST],
  ["get-content gc cat type", cmdlet("Read")],
  ["set-content", cmdlet("Write")],
  ["select-string sls", SEARCH],
  ["findstr", SEARCH],
  ["rg", ripgrep],
  ["get-location gl pwd", LOCATION],
  ["new-item ni mkdir md", cmdlet("Create")],
  ["remove-item ri rm del", cmdlet("Delete")],
  ["copy-item cpi cp copy", cmdlet("Copy")],
  ["move-item mi mv move", cmdlet("Move")],
];
const POWERSHELL_PROGRAMS: Programs = Object.fromEntries(
  CMDLETS.flatMap(([names, action]) => names.split(" ").map((name) => [name, action])),
);

/** Options with which any program only explains itself, or lists or previews what it would do. */
const WITHOUT_ACTION =
  /^(--?(help|version)|[-/]\?|--(dry-?run|no-run|collect-?only|list-?tests?(-\w+)*|show-?config))(=|$)/i;

function describeProgram(path: string, args: string[], programs: Programs): string | undefined {
  const name = baseName(path).replace(/\.(exe|cmd|bat)$/i, "");
  if (args.some((word) => WITHOUT_ACTION.test(word))) return undefined;
  // The commands of the shell itself have another use for -h, as in `ls -h`.
  if (args.includes("-h") && Object.hasOwn(PROGRAMS, name)) return undefined;
  return lookUp(programs, name, args);
}

/** The words that are neither one of these flags nor an option with its value, such as files and unknown options. */
function otherWords(args: string[], flag: RegExp, optionWithValue: RegExp): string[] {
  const others: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const word = args[index]!;
    if (optionWithValue.test(word)) index++;
    else if (!flag.test(word)) others.push(word);
  }
  return others;
}

const isInput = (word: string) => word === "-";

const PART_FLAG =
  /^-(\d*[fFqrvz]*|[fFqrvz]*[cns][+-]?[\d.]+\w*|-(bytes|lines|sleep-interval)=.+|-(follow|quiet|silent|verbose))$/;
const showsPart = (args: string[]) => otherWords(args, PART_FLAG, PART_OPTION).every(isInput);

/** Without the options that make `grep` read files, such as -r and -f. */
const MATCH_FLAG =
  /^-([abcEFGhHiIlLnoPqsTUvwxyzZ]*([ABCm]?\d+)?|-(count|extended-regexp|fixed-strings|ignore-case|invert-match|line-number|only-matching|quiet|word-regexp)|-colou?r(=\w+)?|-(max-count|((after|before)-)?context)=\d+)$/;
const MATCH_OPTION = /^-([abcEFGhHiIlLnoPqsTUvwxyzZ]*[ABCme]|-(max-count|((after|before)-)?context))$/;
const showsMatches = (args: string[]) => {
  const words = otherWords(args, MATCH_FLAG, MATCH_OPTION);
  if (args.some((word) => /^-\w*e$/.test(word))) return words.every(isInput);
  const [pattern = "-", ...files] = words;
  return !isOption(pattern) && files.every(isInput);
};

/** Tells for each program whether it only shows a part of what is piped to it, given the words after its name. */
const OUTPUT_FILTERS: Record<string, (args: string[]) => boolean> = {
  head: showsPart,
  // It can also start at a line, as in `tail +5`.
  tail: (args) => showsPart(/^\+\d+$/.test(args[0] ?? "") ? args.slice(1) : args),
  wc: (args) => args.every((word) => /^-([clmLw]*|-(bytes|chars|lines|max-line-length|words))$/.test(word)),
  grep: showsMatches,
  egrep: showsMatches,
  fgrep: showsMatches,
  sed: (args) => args.length === 2 && onlyPrintsLines(args),
  // With other words, these two can write to a file.
  sort: (args) => args.every((word) => /^-[bdfghMnrRuV]+$/.test(word)),
  uniq: (args) => args.every((word) => /^-[cdiu]+$/.test(word)),
};

/** Whether the program gets this text, except that Bash can replace a pattern by the names of files. */
function isFixed(part: WordPart): boolean {
  if (part.type === "Literal") return !part.text.includes("\\");
  if (part.type === "DoubleQuoted") return part.parts.every(({ type }) => type === "Literal");
  return part.type === "SingleQuoted" || (part.type === "Glob" && (part.parts ?? []).every(isFixed));
}

const isFixedWord = ({ parts, text }: Word) => (parts ? parts.every(isFixed) : !text.includes("\\"));

/** Such as `2>&1` or `2>/dev/null`. */
function savesNothing(redirection: Redirection): boolean {
  if (redirection.type !== "Redirect") return false;
  const { operator, target } = redirection;
  return target?.text === "/dev/null" || (operator === ">&" && /^[12]$/.test(target?.text ?? ""));
}

/** The words of a command that only runs one program, unless some of them are only known once it runs. */
function wordsOf(command: CommandNode): string[] | undefined {
  if (command.type !== "Command" || !command.name || !command.redirects.every(savesNothing)) return undefined;
  if (command.prefix.some(({ type }) => type === "Assignment")) return undefined;
  const words = [command.name, ...command.args];
  const fixed = words.flatMap((word) => (word.type === "Word" && isFixedWord(word) ? [word.value] : []));
  return fixed.length === words.length ? fixed : undefined;
}

/** Commands that run one after the other, or nothing if some run only after a failure or in the background. */
function stepsOf(source: string): PipelineNode[] | undefined {
  const { commands, errors } = parse(source);
  if (errors?.length || commands.some(({ background }) => background)) return undefined;
  const lists = commands.map(({ command }) => command);
  if (lists.some((list) => list.type === "AndOr" && list.operators.includes("||"))) return undefined;
  return lists.flatMap((list) => (list.type === "AndOr" ? list.commands : [list]));
}

/** The command can change the directory first and filter its output, but has to do only one other thing. */
function describeBash(source: string): string | undefined {
  const steps = stepsOf(source) ?? [];
  const action = steps.pop();
  if (!action || !steps.every((step) => step.type !== "Pipeline" && wordsOf(step)?.[0] === "cd")) return undefined;
  if (action.type === "Pipeline" && action.prefixes.length > 0) return undefined;
  const [program, ...filters] = (action.type === "Pipeline" ? action.commands : [action]).map(wordsOf);
  const areFilters = filters.every(
    ([name = "", ...args] = []) => Object.hasOwn(OUTPUT_FILTERS, name) && OUTPUT_FILTERS[name]!(args),
  );
  if (!program || !areFilters) return undefined;
  const [name = "", ...args] = program;
  return describeProgram(name, args, { ...PROGRAMS, ...BASH_PROGRAMS });
}

/** Words of a command that only runs one program. Operators, substitutions and variables match none of them. */
const POWERSHELL_WORD = /(?:[^\s'"`$;&|<>(){}]|'[^']*'|"[^"`$]*")+/g;

function describePowerShell(command: string): string | undefined {
  const text = command.trim();
  // A line break outside quotes starts another command.
  if (/[^ \t]/.test(text.replace(POWERSHELL_WORD, ""))) return undefined;
  const words = (text.match(POWERSHELL_WORD) ?? []).map((quoted) => quoted.replace(/'([^']*)'|"([^"]*)"/g, "$1$2"));
  const [name = "", ...args] = words;
  // PowerShell ignores the case of a name.
  return describeProgram(name.toLowerCase(), args, { ...PROGRAMS, ...POWERSHELL_PROGRAMS });
}

const FILE_TOOLS: Record<string, string> = {
  read: "Read",
  edit: "Edit",
  write: "Write",
  grep: "grep in",
  find: "find in",
  ls: "ls in",
};

/** What a tool call does, from its own arguments alone. Nothing unless that is certain. */
export function describeTool(tool: string, args: unknown): string | undefined {
  if (!isRecord(args)) return undefined;
  const { path, command } = args;
  if (Object.hasOwn(FILE_TOOLS, tool)) {
    return typeof path === "string" && path ? `${FILE_TOOLS[tool]} ${baseName(path)}` : undefined;
  }
  if (typeof command !== "string") return undefined;
  if (tool === "bash") return describeBash(command);
  return tool === "powershell" ? describePowerShell(command) : undefined;
}

/** One line per argument, with texts as they are, so that a long command or file stays readable. */
export function argumentsText(args: unknown): string {
  if (!isRecord(args)) return args === undefined || args === null ? "" : JSON.stringify(args);
  return Object.entries(args)
    .map(([name, value]) => `${name}: ${typeof value === "string" ? value : JSON.stringify(value, null, 2)}`)
    .join("\n");
}
