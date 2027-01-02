# TaskCrew architecture

This map is for contributors. For installation and use, see [README.md](README.md); for the collection, see the root
[ARCHITECTURE.md](../ARCHITECTURE.md).

## Responsibilities

The extension coordinates execution and draws terminal UI. The calling skill (for example Loopwright) owns everything
else: it supplies the agent definitions, writes the prompts, sequences the work, makes decisions, keeps state and reads
the replies. The extension never interprets a reply or chooses the next task.

Out of this version: bundled roles or templates, workflow policy, peer-to-peer messaging between crew members,
taking over a task, and Loopwright hook integration.

## Modules

```mermaid
flowchart TD
  pi["Pi (host)"] --> index["index.ts: tool, /taskcrew command, shutdown"]
  index --> tool["src/tool.ts: validate, resolve, admit, report"]
  index --> control["src/control.ts: model-only task control"]
  control --> lifecycle
  index --> inspector["src/inspector.ts: task list, inspector and controls"]
  index --> settings["src/settings.ts: settings view"]
  index --> renderer["src/renderer.ts: labels, live area and result lines"]
  index --> transcript["src/transcript.ts: saved results and completion evidence"]
  index --> completion["src/completion.ts: branch-local notification and model projection"]
  completion --> transcript
  index --> config["src/config.ts: taskcrew/settings.json"]
  settings --> config
  index --> cleanup["src/history-cleanup.ts: expired sessions, when Pi starts"]
  inspector --> reader["src/history-reader.ts: saved activity of a task"]
  tool --> history["src/history.ts: private storage for child sessions"]
  cleanup --> history
  reader --> history
  tool --> agents["src/agents.ts: discovery and project trust"]
  tool --> resolve["src/resolve.ts: model, thinking level, tools"]
  tool --> scheduler["src/scheduler.ts: concurrency and FIFO queue"]
  tool --> lifecycle["src/lifecycle.ts: session lifecycle and caller receipts"]
  lifecycle --> board["task board: latest state per task"]
  scheduler --> runner["src/runner.ts: one child Pi process"]
  runner --> extensions["src/extensions.ts: declared extension sources"]
  runner --> events["src/events.ts: JSON event parser"]
  runner --> state["src/execution-state.ts: attempts and final reply"]
  state --> activity["src/activity.ts: what a tool call does"]
  reader --> state
  index --> command["src/command.ts: managed tool availability, authorization and output access"]
  command --> lifecycle
  command --> commandrunner["src/command-runner.ts: non-interactive local execution"]
  commandrunner --> output["src/command-output.ts: bounded recent output and excerpts"]
  output --> logs["src/command-logs.ts: private temporary overflow logs"]
  commandrunner --> processrunner["src/process-runner.ts: shared owned launch and cleanup"]
  runner --> processrunner
  processrunner --> ownership["src/process-ownership.ts: which processes belong to the run"]
  processrunner --> tree["src/process-tree.ts: stop the child and its commands"]
  ownership --> lease["src/windows-scratch-lease.ts: a run's scratch directory"]
  index --> scratch["src/windows-scratch.ts: recovery when Pi starts"]
  scratch --> steps["src/windows-scratch-steps.ts: list, retire and remove"]
  steps --> lease
  board --> inspector
  tool --> renderer
  tool --> verification["src/verification.ts: what is certain of a saved result"]
  transcript --> verification
  renderer --> verification
```

| Module                         | Responsibility                                                                                                        |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------- |
| `index.ts`                     | Registers the tool, its renderer and `/taskcrew`; owns the session; cancels and awaits cleanup on `session_shutdown`. |
| `src/tool.ts`                  | Validates a request, resolves agents and trust, admits calls in order, builds results and the task board.             |
| `src/agents.ts`                | Finds Markdown agents in the global and project directories; decides which project agents may run.                    |
| `src/resolve.ts`               | Resolves model and thinking level independently and checks the tool names.                                            |
| `src/scheduler.ts`             | One concurrency limit across all calls of a session; FIFO queue; cancellation of queued work.                         |
| `src/runner.ts`                | Launches one child with a fresh conversation, collects its events and returns a result; bounds cancellation.          |
| `src/extensions.ts`            | Resolves only declared sources through Pi's package manager and requires an enabled entry point from each.            |
| `src/events.ts`                | Parses the child's JSON event stream and rejects malformed records.                                                   |
| `src/execution-state.ts`       | Tracks attempts, tool activity and usage; only the latest settled attempt can supply a reply.                         |
| `src/process-ownership.ts`     | Records, from launch, which processes belong to a run, so cleanup targets only those.                                 |
| `src/process-tree.ts`          | Platform-specific termination of the child and its ordinary descendants.                                              |
| `src/windows-scratch-lease.ts` | Claims and removes the scratch directory of a Windows run, with the lease that shows who uses it.                     |
| `src/windows-scratch.ts`       | Recovers the directories of killed Pi processes within a time limit; counts what it could not handle.                 |
| `src/windows-scratch-steps.ts` | The file operations of that recovery: list the area, prove a run is over and retire it, remove it.                    |
| `src/renderer.ts`              | Turns calls and task state into safe terminal lines; draws the live area above the editor.                            |
| `src/transcript.ts`            | Finds saved crew and command results in call order, their records, and turns not yet grouped.                         |
| `src/verification.ts`          | Defines what a call saves; verifies outcomes, replies and their labels, each on its own evidence.                     |
| `src/inspector.ts`             | Browses tasks, shows details and requests a move or cancellation through the lifecycle.                               |
| `src/activity.ts`              | Describes recognized tool calls and commands from what is observed, without running or guessing anything.             |
| `src/config.ts`                | Defines, loads, checks and saves the settings.                                                                        |
| `src/settings.ts`              | Shows the settings and turns each key press into one saved change.                                                    |
| `src/history.ts`               | Closes TaskCrew's directory to other users and hands out session files with their records.                            |
| `src/history-cleanup.ts`       | Removes expired sessions that are certain to be over.                                                                 |
| `src/history-reader.ts`        | Reads a saved session for display, without system instructions and private reasoning.                                 |

## A delegation

```mermaid
sequenceDiagram
  participant Parent as Parent session
  participant Tool as tool.ts
  participant Sched as scheduler.ts
  participant Run as runner.ts
  participant Child as Child Pi process
  Parent->>Tool: subagent call (single or tasks)
  Tool->>Tool: validate, discover agents, check trust, resolve
  Tool->>Sched: schedule each task
  Sched->>Run: start when capacity is free
  Run->>Run: resolve required extension entry points
  Run->>Child: launch with fresh conversation, tools and resolved extensions
  Run->>Child: send initial frame over inherited stdin (with instructions for nonblank profiles)
  Child-->>Run: receiver acknowledges handoff
  Run->>Child: send task as RPC prompt
  Child-->>Run: JSON events
  Run-->>Tool: progress (output, tools, usage)
  Tool-->>Parent: progress updates for the terminal
  Child-->>Run: final reply, then exit
  Run-->>Tool: result (completed, failed or cancelled)
  Tool-->>Parent: reply unchanged, or JSON array in input order
```

## Decisions that shape the code

- **Trust.** [Trust and permissions](README.md#trust-and-permissions) has the rules. `prepare` in
  [src/tool.ts](src/tool.ts) applies them to every agent of a call before any task starts, and says why.
- **Required extensions.** The caller chooses agents and owns guard policy. After batch admission, the runner uses
  Pi's temporary `--extension` cache, but forwards only resolved extension entry points with `--no-extensions`.
  Remote-package runs in the same parent are serialized through child cleanup because Pi's temporary npm installs
  share a mutable prefix. Pi's package resolver has no abort signal: cancellation prevents the next source and child
  launch. If the cancellation deadline expires, the lock survives reload and stays held until the resolver settles.
  It does not coordinate with other Pi processes.
  The child relies on Pi's startup diagnostics for factory failures; it does not probe runtime hooks. The parent
  advertises support via the [capability query](README.md#require-pi-extensions).
- **Scheduling.** The limits come from `taskcrew/settings.json`, never from the parent model. `execute` in
  [src/tool.ts](src/tool.ts) admits calls in submission order, including after one that leaves early. It captures the
  configured execution mode at submission for direct crew calls, using Pi's nested-call routing in `index.ts` to
  leave calls by other tools under their caller's control.
- **Task lifecycle.** [`src/lifecycle.ts`](src/lifecycle.ts) owns the running tasks and their deadlines for a session.
  A start or move to the background changes the caller's response to a receipt without restarting the task or replacing
  its final result. Only crew members go through the FIFO scheduler. Managed commands and crew members share process
  ownership and cleanup, not each other's permissions.
- **Task control.** Pi owns tool selection and rejects nested calls to the model-only control tool. TaskCrew records
  ownership in the lifecycle only when a direct launch writes its task numbers. The in-memory owner ties the task to
  that entry and session; restored history does not grant control. Cancellation uses the same per-task abort and
  final-result path as the inspector, without consulting the settings for command launches or output access. Steering
  uses a channel owned by the individual runner, available once Pi accepts the prompt and starts the run. Pi owns
  steering and its queue; TaskCrew correlates replies by request ID and bounds the wait without retrying.
- **Managed tools.** Pi owns tool selection and restoration, call and result hooks, and prompt construction. Both tools
  use `prepareLoadout` in [`src/command.ts`](src/command.ts) to hide their declarations when unavailable. Pi builds the
  standard rules from visible tools' `promptGuidelines`. Hidden tools can still be callable, so each execution checks
  the active tools, trusted opt-in and local protections independently. See [Managed commands](README.md#managed-commands)
  for policy and visibility limits, and the [availability](tests/command-availability.test.ts) and
  [restoration](tests/command-availability-regression.test.ts) tests.
- **Settings.** [Settings](README.md#settings) has the contract. Managed tools, startup history cleanup, first crew use
  and the settings view read the file independently. Each uses `verifySettings` in [`src/history.ts`](src/history.ts).
  The first trust refusal on read or save blocks both managed tools for the session and triggers one warning, even if
  parsing also fails. See [settings distrust tests](tests/settings-distrust.test.ts).
  After a change in the settings view, `index.ts` hands the saved configuration to the same tool, scheduler and board, so
  that no queue is replaced. `saveConfig` checks and changes the file as it is by then, and replaces it only once the new
  one is complete. A lock file next to it keeps other Pi processes from saving between the last comparison and the
  replacement. Links lead to the same place as before, and the access rights stay.
- **Managed command confirmation.** Regular mode already shows settings in a Pi overlay. In fullscreen, the confirmation
  uses its own Pi overlay so widgets sharing the editor slot cannot clip the warnings. Pi handles placement, focus and
  input routing. [`src/settings.ts`](src/settings.ts) requires room for the question, both warnings and both choices
  before accepting Enable. See [settings layout tests](tests/background-settings.test.ts).
- **History.** [History and privacy](README.md#history-and-privacy) has the contract. The child Pi writes its own native
  session, and the parent only notes in a `.record` file next to it which processes use it and when the task ended. Cleanup
  needs this record, and keeps the session if anything is uncertain. It leaves an empty `.expired` file, the only proof
  that a session expired, because forks and later settings cannot tell. The parent's session holds an entry with the file
  of each task, so its branches decide which history is shown. The files are outside the directories in which Pi looks for
  sessions. A failed write in the child is Pi's to handle, and TaskCrew does not wrap its session writer.
- **Task numbers.** The parent's session notes the numbers of a call when its first task reports, so that they are not
  given again if Pi is killed before the result is saved.
- **Results.** [Call the tool](README.md#call-the-tool) has the contract for replies and size limits. `src/tool.ts`
  builds what the parent receives and the task details; the display reads both and changes neither.
- **Child events.** `src/events.ts` checks messages of known roles against Pi's message types, also those in the summaries
  of a turn (`turn_end`) and of a run (`agent_end`), and ignores unknown roles and event types. Execution events, tool
  result messages and both summaries can describe the same call. Each of them makes `src/execution-state.ts` wait for a
  fresh reply, but only execution events count as tool activity on display. Only a `message_end` delivers a reply and its
  usage. A run summary arrives after the replies, so its last tool result counts unless the latest delivered reply is
  among those that the summary lists after it.
- **Tool activity.** [Task numbers and limits](README.md#task-numbers-and-limits) has the contract.
  `src/execution-state.ts` keeps one list per task, in the order of the starts: the newest calls, and older ones only
  while they run. The board and the list name those that run, or else the last one to end, which is kept apart from that
  list because it can be an older one. `src/activity.ts` describes a call once, when its start is recorded, and not again
  for each drawing. It parses Bash with `unbash`, and describes a command only if none of its words depend on running it
  and the parser reports no error. The inspector adds the calls from the saved history, matched by their place, so that each
  is listed once. Pi saves the results of calls that ran at once only after the last one has ended, so a saved call can
  lack its result until then.
- **Transcript.** The conversation holds a fixed label for each call and one group of results per parent turn; progress
  goes to a widget above the editor. `index.ts` adds the group in Pi's `turn_end`; [src/transcript.ts](src/transcript.ts)
  finds what belongs in it, live and restored, and [src/renderer.ts](src/renderer.ts) draws it.
  Command rows use Pi's saved result, not live output, so a result hook's replacement survives grouping and resume.
  The dispatch record ties the task number to the call and verifies the proposed command before reuse on resume.
- **Crew outcomes.** `index.ts` records how each call ended, apart from its result, and marks both with the call's place: the
  saved parent reply and the position among its calls. [src/transcript.ts](src/transcript.ts) finds the records of a
  result by it, [src/verification.ts](src/verification.ts) decides what they and the result prove, and
  [src/renderer.ts](src/renderer.ts) draws that without looking at saved data itself. There is one saved format, defined
  by `CallDetails` and `CallOutcomes`; anything else counts as unverified. Reading a saved value can throw, which
  `src/verification.ts` turns into missing evidence, also for `src/transcript.ts` and `index.ts`. A group entry whose
  list is missing this way shows nothing, and `ungroupedTurns` finds its turn again. Pi keeps the component of a group,
  which keeps what it drew. So if `turn_end` adds a group for results that are already on screen, `index.ts` makes every
  group draw itself again. A status needs a record that agrees with the reply and the call's own details or, without
  those, with what the parent asked for. Replies are checked apart from the statuses, so one over the size limit can be
  shown without a status. [Results in the conversation](README.md#results-in-the-conversation) has the guarantee and its
  limit.
- **Background completions.** Pi owns scheduling of model turns, rendering native views and writing the session tree.
  [src/completion.ts](src/completion.ts) keeps one pending delivery per acknowledged direct call or batch, so the
  [resumption query](README.md#query-automatic-resumption) and delivery use the same branch ownership check. TaskCrew
  groups ready results and gives Pi the terminal-safe message with `sendMessage` only after checking idleness and the
  active branch. A separate Pi custom entry records the status and the digest of the expected display content. This
  keeps status verifiable if the saved message is replaced or loses its evidence
  reference. History-enabled crew calls also reuse `CallOutcomes` to verify replies from the saved text.
  `context_with_system` substitutes in-memory originals for matching messages on the active branch, after Pi's
  conversation filters. The same hook adds a request-only reminder if a direct acknowledgement matches the original
  receipt both at the end of the turn and in the outgoing request. The acknowledgement stays a single JSON block and
  the reminder never enters the session transcript. Native summaries bypass that projection. See
  [Background completions](README.md#background-completions) and the offline Pi checks in
  [`tests/background-completion.test.ts`](tests/background-completion.test.ts),
  [`tests/background-session.test.ts`](tests/background-session.test.ts) and [`tests/background-display.test.ts`](tests/background-display.test.ts).
- **Deferred delivery.** To use Pi's command-only `waitForIdle`, [`index.ts`](index.ts) queues an internal wake with
  `sendUserMessage`. Pi's public API provides no way to cancel a queued wake. See
  [Background completions](README.md#background-completions) for the limits of the command handler and `input` hook
  after reload.
- **Native rows.** Pi alone draws the rows of other tools.
  [Results in the conversation](README.md#results-in-the-conversation) has the limit that follows, of which the group only
  warns.
- **Cancellation.** [Call the tool](README.md#call-the-tool) has the contract. Ownership of the child's processes is
  recorded from launch, so only those are stopped, under one shared deadline. Linux, macOS and Windows use different
  mechanisms behind `process-ownership.ts` and `process-tree.ts`. The runner finalizes the event parser once when
  resolving the child outcome, without waiting for child close if termination fails while the child is still running.
- **Instruction input.** All children use RPC over inherited stdin (passed through by the Windows job launcher).
  The [bundled receiver](src/instruction-receiver.ts) acknowledges the [initial frame](src/instruction-pipe.ts) after
  reading it in full. For nonblank instructions it first registers the system prompt hook; only those profiles use an
  empty `--append-system-prompt` argument to disable Pi's addendum discovery. The base prompt and context files are
  unchanged. After the run settles and outstanding steers have a receipt or time out, the runner closes stdin to shut
  Pi down.
- **Windows scratch.** The parent, the launcher, the job helper and their compilers keep the lease of a run's directory
  open. The parent also holds a lease for the periodic listing from spawn to close.
  [src/windows-scratch-steps.ts](src/windows-scratch-steps.ts) retires a run only while it holds that lease alone, and a
  retired lease is refused by whoever opens it later. So age, process IDs and the parent's exit play
  no part. A listing or removal keeps a file open in every directory it goes through, the area included, so that no link
  can take the place of one. [Temporary files on Windows](README.md#temporary-files-on-windows) has the contract.
- **Inspector.** `/taskcrew` renders the latest bounded task views and saved history on the current branch. Rendering
  can refresh replies from verified saved results; it doesn't affect execution. Explicit background and cancellation
  actions go through the lifecycle. Opening a task doesn't enter its output into the conversation or a model request.

## Where to look

- Add a tool field: `src/tool.ts` (schema and `parseTask`), then `src/resolve.ts` and `src/runner.ts` for the child's
  arguments.
- Change what the terminal shows: `src/renderer.ts` for labels, progress and results, `src/transcript.ts` for which
  results form a group, `src/verification.ts` for what counts as certain, `src/inspector.ts` for the list and inspector.
- Add a setting: `src/types.ts` and `src/config.ts` for its values and default, then `src/settings.ts` to show it.
- Change how a child's events count: `src/events.ts`, then `src/execution-state.ts`.
- Change cleanup: `src/process-ownership.ts` and `src/process-tree.ts`, with `src/process-runner.ts` for the shared deadline.
  For what a killed Pi leaves on Windows: `src/windows-scratch.ts`.
- Tune command output: [`COMMAND_OUTPUT_LIMITS` in `src/command-output.ts`](src/command-output.ts#L5), with overflow,
  paging and cleanup coverage in [`tests/background-shell.test.ts`](tests/background-shell.test.ts) and grouped excerpts
  in [`tests/background-completion.test.ts`](tests/background-completion.test.ts). See [Output limits and retention](README.md#output-limits-and-retention).
- Tests mirror the modules in `tests/`; `tests/support/` holds the stand-in Pi process and shared setup.
- `assets/` holds the README's recording and screenshots of the real Pi. See [the capture procedure](assets/CAPTURE.md)
  for the host setup, demo project and manual comparison.

## Develop

From the repository root:

```sh
npm --prefix taskcrew ci
npm --prefix taskcrew run typecheck
npm --prefix taskcrew run format:check
npm --prefix taskcrew test
```

Tests use a stand-in Pi process and need no credentials or model calls. Hosted CI runs the full suite on Ubuntu and
Windows and checks formatting on Ubuntu. Windows splits the suite across four runners with two Vitest workers each to
limit contention during process startup. Windows CI allows 15 seconds per test unless the test sets its own deadline.
To reproduce one part, use the fraction from the job name in `.github/workflows/taskcrew.yml`:

```sh
npm --prefix taskcrew test -- --shard=1/4 --maxWorkers=2 --testTimeout=15000
```

Verify macOS changes locally.

### Manual smoke tests

These checks use a real model, so run them by hand with your own agents, on Linux at minimum:

1. A scout agent returns a reply for one task.
2. A batch of two scouts runs in parallel; `/taskcrew` shows both, switches between them, and Escape returns without
   stopping them.
3. A review agent whose reply is a JSON verdict returns that JSON unchanged.
4. Cancelling a running batch stops the children and any command they started.
5. A task-level `model` and `thinkingLevel` take effect, in a single task and in a batch.
6. A project agent is refused without trust and runs once trusted or approved.

### Investigate Windows cancellation cleanup

In GitHub **Actions → taskcrew → Run workflow**, select the branch to investigate and enable **Run Windows diagnostics
instead of the normal checks**. Choose `powershell` to compare a normal process listing with one interrupted during
startup, `cancellation` to run the [reported cancellation case](https://github.com/xuansontrinh/pi-extensions/issues/23),
or `both` (the default). Set 1–30 repetitions (default 10). With diagnostics disabled, a manual run performs the normal
CI checks. The investigation uses a stand-in Pi and needs no credentials.

Read the JSON in **Observe PowerShell and cancellation cleanup**. Each attempt reports elapsed milliseconds from
process start to interruption (if any), exit, close, and return of the listing or agent run. For cancellation, the
process timings describe the Windows launcher; the test checks that the termination tool failed after the launcher
exited and that the stand-in Pi is gone. The report counts temporary directory entries observed during the run, at
return, and after a further observation window of at least 500 ms. `policyFiles` counts only PowerShell policy-test
files at those same phases. `transient` counts attempts where at least one entry present at return was gone at the
final observation; `persistent` counts attempts with any entries still present then. One attempt can count toward
both. The report contains no filenames, file contents, instruction text, or environment values.

Compare the PowerShell controls first. The watcher can miss short-lived files, and an entry still present at the final
observation may disappear later. An incomplete observation fails the job rather than counting as clean. Zero observed
leftovers on Windows does not rule out an intermittent failure, and simulated observations on Linux verify the
reporting logic, not the Windows behavior.

The separate **Run the bounded cancellation attribution experiment** option is for the pre-fix reproduction in #23.
In the [calibrated run](https://github.com/xuansontrinh/pi-extensions/actions/runs/51783083874/job/160086838512), guided
interruptions reproduced the policy-file pair five times, only in the listing's temporary directory. On fixed revisions
this experiment can report `incomplete` because the listing no longer uses the temporary directory it expects. Use
normal CI and the `cancellation` diagnostic to check cleanup on fixed revisions.
