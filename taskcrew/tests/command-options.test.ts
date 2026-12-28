import { expect, it } from "vitest";
import { describeTool } from "../src/activity.js";

const describeBash = (command: string) => describeTool("bash", { command });

it.each([
  ["head -c 1K notes.txt", "Read notes.txt"],
  ["head -qc 1K notes.txt", "Read notes.txt"],
  ["head --bytes 1MB notes.txt", "Read notes.txt"],
  ["tail -n 2k -s 0.5 logs/app.log", "Read app.log"],
  ["tail -f logs/app.log", "Read app.log"],
  ["head -c 1K a.txt b.txt", "Read files"],
  ["head -c 1K", undefined],
])("does not take a limit for a file in %j", (command, label) => {
  expect(describeBash(command)).toBe(label);
});

it.each([
  ["prints lines of several files", "sed -n '1,5p;9p' a.ts b.ts", "Read files"],
  ["would replace the file by the printed lines", "sed -n 1,5p -i a.ts", undefined],
  ["prints lines of no named file", "sed -n 1,5p", undefined],
  ["counts more than lines", "wc -l -c a.ts", undefined],
  ["counts bytes", "wc -c a.ts", undefined],
  ["writes the diff to a file", "git diff --output=changes.diff", undefined],
  ["runs a script file", "node build.js", undefined],
])("tells a command that %s: %j", (_what, command, label) => {
  expect(describeBash(command)).toBe(label);
});

it.each([
  "npm --package-lock-only install",
  "npm --package-lock-only=true install",
  "npm --prefix app --package-lock-only=true ci",
  "npm -s i --package-lock-only",
  "pnpm --lockfile-only install",
  "pnpm --lockfile-only=true install",
  "pnpm --dir app install --lockfile-only",
])("does not call %j an install, because it only updates the lockfile", (command) => {
  expect(describeBash(command)).toBeUndefined();
});

it.each([
  ["cd app && cd web && npm test", "Run tests"],
  ["cd app; npm test", "Run tests"],
  ["cd app\nnpm test # all of them", "Run tests"],
  ["npm test \\\n  --silent", "Run tests"],
  ["npm test 2>&1 | tail -20", "Run tests"],
  ["npm test |& grep -A 3 FAIL", "Run tests"],
  ["npm test > /dev/null 2>&1", "Run tests"],
  ["npm test 1>&2 < /dev/null", "Run tests"],
  ["git diff | sed -n '1,80p' | wc -l", "View Git diff"],
  ["find . -name '*.ts' | sort -u | head -c 1K", "Find files"],
  ["git log --oneline | sort | uniq -c", "Git log"],
  ["npm test | head -n -5 | tail +5", "Run tests"],
  ["npm test | tail -fn 20 -", "Run tests"],
  ["npm test | head --lines=20 -q", "Run tests"],
  ["rg --files src | wc -lw", "List files"],
  ["rg --files src | wc --lines -", "List files"],
  ["npm test | grep -inA3 FAIL", "Run tests"],
  ["npm test | grep -iC 3 FAIL -", "Run tests"],
  ["npm test | grep --color=never --max-count 5 FAIL", "Run tests"],
  ["npm test | grep -e FAIL -ie error", "Run tests"],
  ["npm test | grep 500", "Run tests"],
  ["npm test | egrep -v 'ok|skip'", "Run tests"],
  ['rg "say \\"hi\\"" src', "Search files"],
  ["cat app/[id]/page.tsx", "Read page.tsx"],
])("describes the only action of %j", (command, label) => {
  expect(describeBash(command)).toBe(label);
});

it.each([
  ["runs another program first", "npm run build && npm test"],
  ["runs another program after a failed change of the directory", "cd app || npm test"],
  ["only changes the directory", "cd app"],
  ["runs in the background", "npm test &"],
  ["negates the outcome", "! npm test"],
  ["filters what changes the directory", "cd app | head && npm test"],
  ["writes to a file named like an output", "npm test > 1"],
  ["writes to a file through >&", "npm test >& out.log"],
  ["reads its input from a file", "npm test < input.txt"],
  ["reads its input from the command itself", "node -e 1 <<EOF\ntext\nEOF"],
  ["sorts into a file", "git diff | sort -o changes.diff"],
  ["sorts into a file named next to other options", "git diff | sort -uochanges.diff"],
  ["writes unique lines to a file", "git diff | uniq - changes.diff"],
  ["writes from its filter", "git diff | sed -n 'w changes.diff'"],
  ["shows a file instead of the output", "npm test | tail notes.txt"],
  ["shows a file with a number as its name", "npm test | tail 5"],
  ["searches files instead of the output", "npm test | grep FAIL notes.txt"],
  ["searches a file for a number", "npm test | grep 500 notes.txt"],
  ["searches a file for a pattern given as an option", "npm test | grep -e FAIL notes.txt"],
  ["searches a file for a pattern attached to its option", "npm test | grep -eFAIL notes.txt"],
  ["searches a file for a pattern that looks like an option", "npm test | grep -e -A 3"],
  ["searches a directory", "git diff | grep -r TODO"],
  ["searches a directory with combined options", "git diff | grep -ri TODO"],
  ["searches a directory with an option after the pattern", "git diff | grep TODO -nR"],
  ["searches a directory with a long option", "git diff | grep --recursive TODO"],
  ["searches a directory with another option", "git diff | grep -d recurse TODO"],
  ["reads patterns from a file", "git diff | grep -f patterns.txt"],
  ["reads patterns from a file with a long option", "git diff | grep --file=patterns.txt"],
  ["counts lines of the listed files", "rg --files -0 src | wc -l --files0-from=-"],
  ["counts lines of a file", "git diff | wc -l notes.txt"],
  ["counts lines of a file with a number as its name", "git diff | wc -l 5"],
  ["runs another program on the output", "git diff | xargs rm"],
  ["has a filter with a name that every object has", "npm test | constructor"],
  ["defines its program", "npm() { ./publish.sh; }; npm test"],
  ["is in a group", "(npm test)"],
  ["contains a variable in quotes", 'cat "$FILE.ts"'],
  ["contains a substitution in quotes", 'node -e "`./publish.sh`"'],
  ["contains a list of alternatives", "cat {a,b}.ts"],
  ["contains an encoded word", "cat $'a.ts'"],
  ["is not complete", "npm test &&"],
])("does not describe a command that %s: %j", (_what, command) => {
  expect(describeBash(command)).toBeUndefined();
});

it("still describes an install and a script next to options of the package manager", () => {
  expect(describeBash("npm --prefix app ci")).toBe("Install dependencies");
  expect(describeBash("pnpm --dir app install --frozen-lockfile")).toBe("Install dependencies");
  expect(describeBash("npm run build --package-lock-only")).toBe("Run script build");
});
