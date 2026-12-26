# Subagents architecture

This map is for contributors. For installation and use, see [README.md](README.md); for the collection, see the root
[ARCHITECTURE.md](../ARCHITECTURE.md).

## Responsibilities

The extension coordinates execution and draws terminal UI. The calling skill (for example Loopwright) owns everything
else: it supplies the agent definitions, writes the prompts, sequences the work, makes decisions, keeps state and reads
the replies. The extension returns a reply untouched, never interprets it and never chooses the next task.

Out of this version: bundled roles or templates, workflow policy, background agents, persistent child sessions,
messaging between agents, steering or taking over a task, and Loopwright hook integration.

## Modules

```mermaid
flowchart TD
  pi["Pi (host)"] --> index["index.ts: tool, /subagents command, shutdown"]
  index --> tool["src/tool.ts: validate, resolve, admit, report"]
  index --> inspector["src/inspector.ts: read-only task view"]
  index --> renderer["src/renderer.ts: labels, live area and result lines"]
  index --> transcript["src/transcript.ts: saved results of each turn"]
  index --> config["src/config.ts: subagents.json limits"]
  tool --> agents["src/agents.ts: discovery and project trust"]
  tool --> resolve["src/resolve.ts: model, thinking level, tools"]
  tool --> scheduler["src/scheduler.ts: concurrency and FIFO queue"]
  tool --> board["task board in tool.ts: latest state per task"]
  scheduler --> runner["src/runner.ts: one child Pi process"]
  runner --> extensions["src/extensions.ts: declared extension sources"]
  runner --> events["src/events.ts: JSON event parser"]
  runner --> state["src/execution-state.ts: attempts and final reply"]
  runner --> ownership["src/process-ownership.ts: which processes belong to the run"]
  runner --> tree["src/process-tree.ts: stop the child and its commands"]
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

| Module                         | Responsibility                                                                                                         |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| `index.ts`                     | Registers the tool, its renderer and `/subagents`; owns the session; cancels and awaits cleanup on `session_shutdown`. |
| `src/tool.ts`                  | Validates a request, resolves agents and trust, admits calls in order, builds results and the task board.              |
| `src/agents.ts`                | Finds Markdown agents in the global and project directories; decides which project agents may run.                     |
| `src/resolve.ts`               | Resolves model and thinking level independently and checks the tool names.                                             |
| `src/scheduler.ts`             | One concurrency limit across all calls of a session; FIFO queue; cancellation of queued work.                          |
| `src/runner.ts`                | Launches one child with a fresh conversation, collects its events and returns a result; bounds cancellation.           |
| `src/extensions.ts`            | Resolves only declared sources through Pi's package manager and requires an enabled entry point from each.             |
| `src/events.ts`                | Parses the child's JSON event stream and rejects malformed records.                                                    |
| `src/execution-state.ts`       | Tracks attempts, tool activity and usage; only the latest settled attempt can supply a reply.                          |
| `src/process-ownership.ts`     | Records, from launch, which processes belong to a run, so cleanup targets only those.                                  |
| `src/process-tree.ts`          | Platform-specific termination of the child and its ordinary descendants.                                               |
| `src/windows-scratch-lease.ts` | Claims and removes the scratch directory of a Windows run, with the lease that shows who uses it.                      |
| `src/windows-scratch.ts`       | Recovers the directories of killed Pi processes within a time limit; counts what it could not handle.                  |
| `src/windows-scratch-steps.ts` | The file operations of that recovery: list the area, prove a run is over and retire it, remove it.                     |
| `src/renderer.ts`              | Turns calls and task state into safe terminal lines; draws the live area above the editor.                             |
| `src/transcript.ts`            | Finds the saved subagent results of each parent turn, their records, and the turns not yet grouped.                    |
| `src/verification.ts`          | Defines what a call saves; verifies outcomes, replies and their labels, each on its own evidence.                      |
| `src/inspector.ts`             | Read-only view of one task at a time with switching and scrolling.                                                     |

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
  opt nonblank agent instructions
    Run->>Child: send instruction frame over inherited stdin
    Child-->>Run: receiver acknowledges handoff
    Run->>Child: send task as RPC prompt
  end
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
- **Scheduling.** The limits come from `subagents.json`, never from the parent model. `execute` in
  [src/tool.ts](src/tool.ts) admits calls in submission order, including after one that leaves early.
- **Results.** [Call the tool](README.md#call-the-tool) has the contract for replies and size limits. `src/tool.ts`
  builds what the parent receives and the task details; the display reads both and changes neither.
- **Child events.** `src/events.ts` checks messages of known roles against Pi's message types, also those in the summaries
  of a turn (`turn_end`) and of a run (`agent_end`), and ignores unknown roles and event types. Execution events, tool
  result messages and both summaries can describe the same call. Each of them makes `src/execution-state.ts` wait for a
  fresh reply, but only execution events count as tool activity on display. Only a `message_end` delivers a reply and its
  usage. A run summary arrives after the replies, so its last tool result counts unless the latest delivered reply is
  among those that the summary lists after it.
- **Transcript.** The conversation holds a fixed label for each call and one group of results per parent turn; progress
  goes to a widget above the editor. `index.ts` adds the group in Pi's `turn_end`; [src/transcript.ts](src/transcript.ts)
  finds what belongs in it, live and restored, and [src/renderer.ts](src/renderer.ts) draws it.
- **Outcomes.** `index.ts` records how each call ended, apart from its result, and marks both with the call's place: the
  saved parent reply and the position among its calls. [src/transcript.ts](src/transcript.ts) finds the records of a
  result by it, [src/verification.ts](src/verification.ts) decides what they and the result prove, and
  [src/renderer.ts](src/renderer.ts) draws that without looking at saved data itself. There is one saved format, defined
  by `CallDetails` and `CallOutcomes`; anything else counts as unverified. Reading a saved value can throw, which
  `src/verification.ts` turns into missing evidence, also for `src/transcript.ts` and `index.ts`. A group entry whose
  list is missing this way shows nothing, and `ungroupedTurns` finds its turn again. Pi keeps the component of a group,
  which keeps what it drew. So if `turn_end` adds a group for results that are already on screen, `index.ts` makes every
  group draw itself again.
  [Watch and inspect](README.md#watch-and-inspect) has the guarantee and its limit.
- **Native rows.** Pi alone draws the rows of other tools. [Watch and inspect](README.md#watch-and-inspect) has the limit
  that follows, of which the group only warns.
- **Cancellation.** [Call the tool](README.md#call-the-tool) has the contract. Ownership of the child's processes is
  recorded from launch, so only those are stopped, under one shared deadline. Linux, macOS and Windows use different
  mechanisms behind `process-ownership.ts` and `process-tree.ts`. The runner finalizes the event parser once when
  resolving the child outcome, without waiting for child close if termination fails while the child is still running.
- **Instruction input.** Print mode treats piped stdin as user input, so children with nonblank instructions use RPC.
  The [bundled receiver](src/instruction-receiver.ts) acknowledges the [instruction frame](src/instruction-pipe.ts)
  only after reading it in full and registering the system prompt hook. An empty `--append-system-prompt` argument
  prevents addendum discovery without changing the base prompt or context files. On Windows the job launcher passes
  through its inherited stdin handle. Loopback requests and handoff failures were verified on Linux with the Node.js
  CLIs for Pi 1.10.0 and 1.11.0. Native macOS and Windows checks use the CI matrix, which does not exercise standalone Pi
  binaries.
- **Windows scratch.** The parent, the launcher, the job helper and their compilers keep the lease of a run's directory
  open. The parent also holds a lease for the periodic listing from spawn to close.
  [src/windows-scratch-steps.ts](src/windows-scratch-steps.ts) retires a run only while it holds that lease alone, and a
  retired lease is refused by whoever opens it later. So age, process IDs and the parent's exit play
  no part. A listing or removal keeps a file open in every directory it goes through, the area included, so that no link
  can take the place of one. [Call the tool](README.md#call-the-tool) has the contract.
- **Inspector.** `tool.ts` keeps the latest bounded view of each task, keyed by task. `/subagents` renders those views.
  Rendering also refreshes the replies in them, in memory only, from the verified replies that Pi saved. It never touches
  execution, so opening, switching and closing cannot start, change or interrupt a task.

## Where to look

- Add a tool field: `src/tool.ts` (schema and `parseTask`), then `src/resolve.ts` and `src/runner.ts` for the child's
  arguments.
- Change what the terminal shows: `src/renderer.ts` for labels, progress and results, `src/transcript.ts` for which
  results form a group, `src/verification.ts` for what counts as certain, `src/inspector.ts` for the task view.
- Change how a child's events count: `src/events.ts`, then `src/execution-state.ts`.
- Change cleanup: `src/process-ownership.ts` and `src/process-tree.ts`, with `src/runner.ts` for the shared deadline.
  For what a killed Pi leaves on Windows: `src/windows-scratch.ts`.
- Tests mirror the modules in `tests/`; `tests/support/` holds the stand-in Pi process and shared setup.
- Hosted CI tests on Ubuntu and Windows and checks formatting on Ubuntu. See `.github/workflows/subagents.yml`.
