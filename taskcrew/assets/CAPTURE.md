# Capture TaskCrew in Pi

Use `background-preview.html` from the approved design folder to compare the screens. Capture the running extension in a terminal; do not capture the preview or its controls. Make a separate review capture for each state at **60 and 110 columns**, with a color theme (`dark`) and a monochrome theme. Keep the terminal at 44 rows for the comparison, and record a compact 30-row run for settings while work continues.

## Host prerequisites

- Use a normal, authorized local Pi terminal with a configured model and the built-in Bash tool. Use a disposable project and a dedicated Pi agent directory, not a session that contains private chat, paths or tool output. Use your usual authorization for the dedicated profile and only trust the demo project you created.
- Keep all restrictions and approval hooks intact. If TaskCrew reports **On · Unavailable**, record its reason as the unavailable example. Do not remove the restricted-helper marker, change a shell protection, or retry a refusal through native Bash. The enabled execution captures must be made separately on a compatible host.
- Install TaskCrew's dependencies with `npm --prefix taskcrew ci` and note `pi --version`. Use the same version throughout. Check the dimensions with `stty size` in the capture terminal before starting Pi. Use the same font and terminal settings throughout. To make a monochrome theme, copy Pi's installed `dist/modes/interactive/theme/dark.json` into the dedicated agent directory's `themes/monochrome.json`, set `name` to `monochrome`, and set the value of every `colors` key to `""` (terminal default). Use a neutral terminal foreground and background. Test with `--use-theme dark` and `--use-theme monochrome`.

In the demo project, start Pi with full terminal interaction:

```sh
pi --agent-dir "$demo_agent_dir" --no-session --use-theme dark -e "$extensions_checkout/taskcrew/index.ts"
```

`demo_agent_dir` and `extensions_checkout` are absolute paths to the dedicated profile and this checkout. Install the README's `scout` profile in that directory. Use the editor to opt in via `/taskcrew settings`; keep the original screenshots of Off, the Cancel-first dialog, and the saved value. For a clean unavailable example, start a separate read-only Pi terminal with `--tools read` using the saved On preference. Check that the delay is visible and inactive, then close that terminal. Use a compatible Pi session for everything below.

## Crew member execution

Open `/taskcrew settings`, select **Crew member execution** and press Enter. Capture Background checked, then choose
Foreground and reopen the picker for the second capture. Compare both against `picker` and `foreground-picker` in
`generated/review/`. Check that Esc cancels an unconfirmed change. The real panel uses the terminal's theme and Pi's
actual keybindings, including Ctrl+C when bound.

For the README recording, start a background batch whose two crew members read the demo `cart.ts`. Open the picker and
choose Foreground while the batch is still running. Return to chat, open the task list and inspect a member, then return
to chat for the automatic completion. The existing batch keeps its BG markers even though the saved choice changed.
A scripted model can make these calls repeatable without sending demo data to a provider.

## Benign command fixture

Create a `cart.ts` with a few lines of fictional checkout logic for the crew to read. In the same directory save `check.cjs`:

```js
const { existsSync } = require("node:fs");
const mode = process.argv[2];
if (!["pass", "fail", "cancel", "overflow"].includes(mode)) throw new Error("Choose a demo case.");
console.log(`Checking cart (${mode})`);
if (mode === "overflow") for (let i = 0; i < 2500; i++) console.log(`Fixture line ${i + 1}`);
const deadline = Date.now() + 180_000;
const poll = setInterval(() => {
  if (existsSync(`release-${mode}`) || Date.now() >= deadline) {
    clearInterval(poll);
    if (!existsSync(`release-${mode}`)) throw new Error("Demo release did not arrive.");
    console.log(mode === "fail" ? "FAIL checkout fixture" : "PASS checkout fixture");
    process.exitCode = mode === "fail" ? 1 : 0;
  }
}, 100);
```

In Pi, ask: “Use `taskcrew_command` exactly once with `command: "node check.cjs pass"`, `timeout: 180` and `background: false`. Wait for the result unless I move it.” Wait for **Started command** and board progress, then press Alt+Down. Wait for the acknowledgement and send a separate chat turn. Open `/taskcrew` and inspect the same numbered task. From a separate terminal in the demo directory, run `touch release-pass` when ready to capture completion. The file is the release signal; do not invoke the command again. Remove release files only once their commands have stopped and before reusing a fixture case.

## Comparison checklist

| Surface                  | Real Pi actions and checkpoints                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Discovery and settings   | Type `/taskcr`, Tab twice, and capture the completed `/taskcrew settings` before Enter. Also capture the `settings` suggestion after `/taskcrew ` and verify Esc dismisses it. Verify Off, On confirmation with Cancel selected, successful Enable, preserved delay, On · Unavailable, and the truthful reason. While a background command is still running, switch Off and verify inspection and completion still work, then switch On without reloading.                     |
| Dispatch and board       | Run the foreground example above. Add one or more `subagent` calls to read `cart.ts`, with short explicit titles. Use a crew concurrency of one and a two-member batch to see queued vs dispatched. Capture the board and chat while both task types are visible. Check the muted action, accented name or command, bold title, number, BG and crew activity.                                                                                                                  |
| Task list and inspectors | While tasks run, send a second chat prompt and reopen `/taskcrew`. Tab between Current run and Session; select a crew member, open its activity and instructions, then inspect a command. Compare elapsed time, timeout and output. Run `node check.cjs overflow` in the background to see truncation and the earlier-output notice; release with `touch release-overflow`. Do not manipulate private log storage to simulate a missing log.                                   |
| Moves and cancellation   | Start another foreground command and move it with B in its inspector. Use a crew batch to check the B scope text. For `node check.cjs cancel`, press X, capture the confirmation, dismiss it with N or Esc, and reopen it and press Y. Check partial output and that other work continues.                                                                                                                                                                                     |
| Mixed result and failure | Run `node check.cjs fail` in the background with an independent background crew member. Release the command with `touch release-fail` when the crew member is about to finish and Pi is still busy with another turn. If Pi delivers two separate notices, keep that evidence but repeat the example for a grouped notice. Verify status counts, one row per task, no replay of the foreground result, and the same task numbers.                                              |
| Denial and edge states   | Use normal Pi approvals in a test project for a pending decision and denial, a project-local crew member for trust, and a conflicting Pi key binding in the disposable profile for the shortcut conflict. Leave native `!` and `!!` untouched. Start a new session while tasks are running to see Stay and Stop and leave. Record any fault-only output or cleanup state that cannot safely be reproduced on the host as uncaptured; do not substitute a simulated screenshot. |

To check Off and On with explicit tool removals on the compatible host, run the focused offline Pi test from the checkout:

```sh
npm --prefix taskcrew test -- tests/command-availability.test.ts -t 'applies Off and On immediately'
```

This also checks that a task can still be inspected, cancelled or completed while Off. It does not replace the live terminal captures.

## Save and verify the assets

Save raw screenshots from the terminal window itself. On X11 (including XWayland), a dedicated Kitty window can be captured with `ffmpeg -f x11grab -window_id <window-id> -i "$DISPLAY" -frames:v 1 /tmp/taskcrew-shot.png`. Use `xwininfo` to confirm that the selected ID belongs only to the demo terminal. Use your terminal/window manager's capture facility on other hosts. For the demo, record the same window and actual keystrokes as dispatch → board → task list → inspect → completion → return to chat. A short capture may be converted with `ffmpeg -i demo.mp4 -vf 'fps=8,scale=1200:-1:flags=lanczos,split[a][b];[a]palettegen[p];[b][p]paletteuse' demo.gif`.

Inspect every screenshot and the animation before publishing. Replace `board.png`, `task-list.png`, `inspector.png`, `settings.png`, and `demo.gif` only with matching, non-sensitive captures. Do not present layout deviations as approved, and keep the four terminal-width/theme sets for manual review rather than as pixel baselines.
