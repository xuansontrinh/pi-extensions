# TaskCrew

**Hand work to several agents at once, and always see what each one is doing.** TaskCrew is an extension for
[Pi](https://github.com/earendil-works/pi). Your session delegates tasks to a crew of agents. Each one works in its own
Pi process with a fresh conversation, so long searches, reviews and test runs do not fill up yours.

![TaskCrew in Pi: four agents work in parallel with live progress, one of their tasks is opened down to the result of a command, and the conversation returns with more work done](assets/demo.gif)

_Recorded in Pi with a demo project and a scripted model._

- **Follow the work.** A live board shows the status, current activity, tool calls and time of each task.
- **Look closer without interrupting.** Open any task to read its tool calls, messages and instructions.
- **Stay in control.** You define the agents and their tools, limit how many run at once, and decide whether their
  sessions are saved on your computer.

[Install](#install) · [Quick start](#quick-start) · [Everyday use](#watch-and-inspect) · [Settings](#settings) ·
[Privacy](#history-and-privacy) · [Troubleshooting](#troubleshooting) · [Reference](#reference)

## Install

You need [Pi](https://github.com/earendil-works/pi) 1.10.0 or later with a model set up, Git, and Node.js with npm.
TaskCrew is tested on Linux. It also supports macOS and Windows, where verification is still pending.

TaskCrew is not on npm yet, so install it from a clone that you keep:

```sh
git clone https://github.com/xuansontrinh/pi-extensions.git
cd pi-extensions
npm --prefix taskcrew ci --omit=dev
```

To try it once, start Pi with `pi -e ./taskcrew/index.ts`. To load it in every session, link it on Linux or macOS:

```sh
mkdir -p ~/.pi/agent/extensions
ln -s "$PWD/taskcrew" ~/.pi/agent/extensions/taskcrew
```

On Windows, or if you prefer no link, run `pi install ./taskcrew/index.ts` instead. Then restart Pi or run `/reload`.

To update, run `git pull` and the `npm` command again in the clone, then restart Pi.

## Quick start

TaskCrew comes without agents, so that you decide what they may do.

**1.** Save this agent as `~/.pi/agent/agents/scout.md`. It can only read and search, and uses the model of your session:

```markdown
---
name: scout
description: Explores the code and reports what it finds.
tools: read, grep, find
---

You are a scout. Answer the question with the files and functions involved, and their line numbers. Do not guess.
```

**2.** Start Pi in one of your projects and ask for it:

> Use the scout agent to explain how this project starts. Name the files involved.

The board appears above the editor while the scout works, and its answer goes back to your session.

**3.** Now let several work side by side:

> Use three scout agents in parallel: one maps the tests, one finds where settings are loaded, and one lists the external
> services this project calls.

While they run, enter `/taskcrew` to look closer. There, Escape only takes you back. In the conversation it interrupts Pi
as usual, which also cancels the tasks.

To give an agent another model, more tools or a guard, see [Define agents](#define-agents).

## Watch and inspect

### The live board

![The live board above the editor, with four running tasks and a queued one](assets/board.png)

The board counts the tasks of the current run by status. It lists the running, failed and queued ones, with their
activity, number of tool calls and elapsed time. The activity says what a tool call does if TaskCrew recognizes it, such
as "Run tests", and otherwise names the tool. In a small terminal the board uses fewer columns, and counts the tasks that
do not fit. You can change what it lists in the [settings](#settings).

### The task list

![The task list with six tasks, their statuses, agents, activity, tool calls and times](assets/task-list.png)

Enter `/taskcrew` to open the list, or the task itself if there is only one. The newest task comes first. Switch between
the current run and the whole session, or filter by status.

### The inspector

![The inspector with the recent activity of a running task, the arguments and result of one tool call, and the latest message](assets/inspector.png)

The inspector shows one task: its model, thinking level, token usage and cost, its latest tool calls, and what the agent
said. Tasks keep running while you look. The list and the inspector are read-only, so they cannot steer, message or cancel
a task. They never show the system instructions or private reasoning.

### Keyboard controls

| Key             | In the task list                               | In the inspector                                             |
| --------------- | ---------------------------------------------- | ------------------------------------------------------------ |
| Up / Down       | Select a task                                  | Select a tool call                                           |
| Enter           | Inspect the task                               | Show or hide the arguments and result of the tool call       |
| Left / Right    |                                                | Switch to the next newer or older task                       |
| Tab             | Switch between the current run and the session |                                                              |
| F               | Filter by status                               |                                                              |
| H               |                                                | Show all available tool calls or only the recent ones        |
| P               |                                                | Show or hide the instructions                                |
| L               |                                                | Open the list                                                |
| S               | Open the settings                              |                                                              |
| PgUp / PgDn     | Scroll by a page                               | Scroll by a page                                             |
| Escape / Ctrl+C | Return to the conversation                     | Go back one step, and in the end to the list or conversation |

The keys to select, confirm, scroll and go back are Pi's own and [can be changed](#change-the-keys).

## Settings

![The settings with the sections Live board, Execution and History](assets/settings.png)

Enter `/taskcrew settings`, or press S in the task list. Up and Down select a setting. Enter goes on to the next choice,
or opens a field for a number, in which Enter saves and Escape cancels. Each change is saved at once, and needs no reload:

- **Live board** settings change the current board immediately.
- **Max concurrency** applies immediately. Raising it starts waiting tasks in order. Lowering it stops none, but starts no
  other until fewer are running.
- **Max batch size** and **Save child sessions** apply to the next delegation.
- **Retention** applies when Pi starts, which is when expired history is removed.

The settings are in `taskcrew/settings.json` in the Pi agent directory, `~/.pi/agent/` by default. No tool call or
project file overrides them. This file has all the defaults, and each entry is optional:

```json
{
  "maxConcurrency": 4,
  "maxBatchSize": 8,
  "history": { "enabled": false, "retentionDays": 14 },
  "board": { "mode": "compact", "maxTasks": "auto", "order": "active" }
}
```

| Setting                 | Values                        | Meaning                                                                                 |
| ----------------------- | ----------------------------- | --------------------------------------------------------------------------------------- |
| `maxConcurrency`        | positive integer              | Tasks running at once in a session. Others wait in first-in, first-out order.           |
| `maxBatchSize`          | positive integer              | Tasks per call. A larger batch is rejected before any task starts.                      |
| `history.enabled`       | `true`, `false`               | Whether new child sessions are [saved on this computer](#history-and-privacy).          |
| `history.retentionDays` | positive integer              | [How long](#retention) a saved session is kept after its task ended.                    |
| `board.mode`            | `"compact"`, `"full"`         | Whether the board only counts completed and cancelled tasks, or lists them too.         |
| `board.maxTasks`        | `"auto"`, `3`, `5`, `8`, `10` | The most tasks on the board. `"auto"` allows 2 to 10, depending on the terminal height. |
| `board.order`           | `"active"`, `"newest"`        | Whether running and failed tasks come first, or the newest ones.                        |

You can also edit the file yourself, or link it to one that you keep elsewhere. Run `/reload` afterwards. A change in the
settings view keeps everything else in the file. If the file is invalid, or other users can change it, the view shows the
error and changes nothing until you have corrected it.

## History and privacy

By default, TaskCrew saves no child sessions. The conversation keeps the instructions and final result of each task, and
the detailed activity is gone when Pi exits.

With **Save child sessions** on, each new task saves a native Pi session in `taskcrew/history/` in the Pi agent directory.
You can then inspect its tool calls and messages after a restart, on every branch of the conversation that has the task.
Forks share the same files. Before you turn it on, note:

- **The files can hold private data**: the inputs and results of tools, including file contents and command output, and
  reasoning that the inspector never shows. They are not encrypted.
- **They stay on this computer.** TaskCrew uploads nothing. Browsing history makes no model requests, and never adds
  anything to your conversation.
- **Other users cannot open them.** TaskCrew closes its own directory to other ordinary users. Securing the Pi agent
  directory around it is up to you. If TaskCrew cannot secure its directory or trust the settings, it warns you and runs
  the tasks without saving them.
- **A temporary session saves nothing.** With `pi --no-session`, child sessions stay in memory whatever the settings say.
- **One computer per directory.** Do not share or synchronize `taskcrew/` between computers: whether a session is still in
  use is judged by the processes of this one.

If saving fails before a task starts, the task runs without it, with a warning. While a task runs, leave the history
directory alone: if a child Pi can no longer write to its session, it can fail, and its task with it. TaskCrew does not run
the task again.

### Retention

When Pi starts, TaskCrew removes the sessions of tasks that ended more than 14 days ago, or as long as you have set.
Looking at a session does not extend this, and turning off saving does not turn off the removal. The task then shows
"History expired", and keeps its instructions and final result.

A session that was interrupted counts from its last activity. It is removed only once the processes that used it are
certain to be gone, and is otherwise kept for a later start. Two kinds are never removed: those with only the parent
process on record, for example because Pi was killed right after the start of the task, or the Windows launcher could not
record the child, and those whose record is damaged. To remove such leftovers, or all history at once, close every Pi and
delete `taskcrew/history/`.

## Troubleshooting

**Agents**

- **`Unknown agent`**: the file is not in `~/.pi/agent/agents/` or `.pi/agents/`, has no `.md` extension, or was
  skipped. The error gives the reason for each file under `Skipped files`.
- **`requires user approval`**: an agent of the project needs explicit trust or your approval; see
  [Trust and permissions](#trust-and-permissions).
- **`unsupported tool`**: `tools` names something other than the built-in tools listed in [Define agents](#define-agents).

**Tasks**

- **A size-limit error**: ask the agent for a shorter reply, or split the batch.
- **A task `failed` with a cleanup warning**: if it says that commands may still be running, stop them yourself.
- **A task fails because its session cannot be written**: the history directory was removed or became read-only while it
  ran. Start the task again, or turn off **Save child sessions**.

**Settings and history**

- **`taskcrew/settings.json` errors**: correct the file by hand; see [Settings](#settings) for the values it accepts.
- **A changed settings file has no effect**: run `/reload`. Only changes in the settings view apply at once.
- **`tasks of this call run without saving their history`**: the message gives the reason, such as settings that other
  users can change, or a link in place of `taskcrew/`. Correct it, then run `/reload`. The tasks themselves are not
  affected.
- **`could not check or remove the history`**: the record next to a session is damaged. TaskCrew keeps both; see
  [Retention](#retention).
- **"History incomplete" or "History missing"**: some of the saved activity was cut off, or the file is gone. The final
  result in the conversation is not affected.
- **`subagents.json` and `subagents/history/`**: TaskCrew neither reads nor removes these files of its earlier versions.

**Windows**

- **`leftover compiler folder(s)` at startup**: harmless; see [Temporary files on Windows](#temporary-files-on-windows).

## Reference

- [Define agents](#define-agents), with [required extensions](#require-pi-extensions)
- [Trust and permissions](#trust-and-permissions)
- [Call the tool](#call-the-tool): input, results, limits and cancellation
- [Results in the conversation](#results-in-the-conversation)
- [Task numbers and limits](#task-numbers-and-limits)
- [Change the keys](#change-the-keys)
- [Temporary files on Windows](#temporary-files-on-windows)

## Define agents

An agent is a Markdown file with YAML frontmatter. Put it in `~/.pi/agent/agents/` to use it in every project, or in
`.pi/agents/` in a project. Only files ending in `.md` are read. For example, `.pi/agents/reviewer.md`:

```markdown
---
name: reviewer
description: Reviews a change for bugs and missing tests.
thinkingLevel: high
tools: read, grep, find, bash
---

You are a reviewer. Read the change with `git diff`. Report only real problems, each with the file and line. Do not edit files.
```

| Field           | Required | Meaning                                                                                                                 |
| --------------- | -------- | ----------------------------------------------------------------------------------------------------------------------- |
| `name`          | yes      | The name that the parent session uses for the agent.                                                                    |
| `description`   | yes      | What the agent is for.                                                                                                  |
| `model`         | no       | `provider/id`. Defaults to the parent session's model.                                                                  |
| `thinkingLevel` | no       | `off`, `minimal`, `low`, `medium`, `high`, `xhigh` or `max`. Defaults to the parent session's level. There is no alias. |
| `tools`         | no       | Comma-separated string or list of built-in tools: `read`, `bash`, `edit`, `write`, `grep`, `find`, `ls`, `powershell`.  |
| `extensions`    | no       | [Required Pi extensions](#require-pi-extensions), as a YAML list of non-empty source strings.                           |

- With no `tools` field the agent gets no tools. Wildcards, `+name`/`-name` selections and unknown names are rejected.
- The text below the frontmatter is appended to the child's system prompt instead of Pi's project or global
  `APPEND_SYSTEM.md`. Without a text, Pi looks for that file as usual.
- A project agent with the same name as a global one replaces it. An invalid `extensions` declaration on a named
  project agent does not fall back to the global agent.
- A file that cannot be read or has invalid frontmatter is skipped. If a call names an agent that was not found, the
  error lists the agents that were, then the skipped files with the reason.
- TaskCrew does not read agents of other tools, such as Claude Code. To reuse one, copy the file and adapt its
  frontmatter to the fields above.

Each child starts with a fresh conversation, the agent's instructions and its tools. Your other extensions, MCP, skills
and prompt templates are not loaded. Pi's normal project instructions (`AGENTS.md`) still apply. The agent's instructions
are never passed in arguments, environment variables or temporary files.

**This is not a sandbox**: an agent with `bash`, `powershell`, `edit` or `write` can change files.

### Require Pi extensions

An agent can require extensions, for example a guard that blocks some tool calls. Put `extensions` in the agent file, not
in the tool arguments:

```yaml
extensions:
  - ./guard.ts
  - /absolute/path/to/local-pi-package
  - npm:@example/pi-guard@1.2.3
  - git:github.com/example/pi-guard@v1
```

Relative paths start at the agent file's directory. Pi resolves local files, directories and remote package sources
(such as npm and Git), installing and caching remote packages as it does for `pi --extension`. Only enabled extension
entry points are forwarded, not the package's skills, prompt templates or themes. Pi's built-in extension sources
are not accepted. Pin remote sources to versions or commits you have reviewed.

A missing or empty source, an installation failure, or a child loader or factory failure stops that task before the
model runs. Other tasks in the batch can still finish. Loading a guard is not a sandbox or proof that its later hooks
work. Use guards that can run unattended: in a child that uses Pi's RPC mode, as one with instructions does, a request for
`confirm`, `select`, `input` or `editor` fails the task, even during startup. One-way UI updates are ignored. In JSON mode,
Pi's own non-interactive behavior applies.

Another Pi extension can check for this feature after initialization, for example in `session_start`:

```ts
let supportsAgentExtensions = false;
pi.events.emit("subagents:capabilities", {
  respond: ({ agentExtensions }: { agentExtensions?: boolean }) => {
    supportsAgentExtensions = agentExtensions === true;
  },
});
```

The response is synchronous. If no extension responds, treat agent-file extensions as unsupported.

## Trust and permissions

Global agents are always available. A project agent runs only if Pi has an explicit trust decision recorded for the
project, or you approve it in a prompt. Pi's implicit trust is not enough, and a non-interactive session refuses a
project agent that has no explicit trust.

The one-time approval lists absolute local paths and the declared remote sources. Review them before approving: packages
may be downloaded and installed, and install scripts and extensions can execute code with your permissions. If any agent's
required approval is refused or unavailable, no task in that batch resolves or installs its required extensions, and none
launches.

## Call the tool

You normally just ask for agents in your own words, and the model calls the `subagent` tool. This section is for prompts,
skills and extensions that rely on the details. One task:

```json
{ "agent": "scout", "title": "Session checks", "task": "Find where sessions are validated.", "thinkingLevel": "low" }
```

A parallel batch, in which each task may set `model` and `thinkingLevel` on its own:

```json
{
  "tasks": [
    { "agent": "scout", "title": "Map the tests", "task": "Describe how the tests are organized." },
    { "agent": "scout", "title": "Find settings", "task": "Find where settings are loaded." }
  ]
}
```

`model` and `thinkingLevel` resolve independently: the task, then the agent definition, then the parent session. The
optional `title` is only for the display, and the agent does not get it. Do not combine `agent`/`task` with `tasks`.

**Results.** A single task returns the agent's final reply exactly as written. A batch returns a JSON array in input
order, one object per task with `agent` and `status` (`completed`, `failed` or `cancelled`), plus `output` (the reply)
or `error`. One failing task does not discard the others. An unknown agent name fails only its own task in a batch.

**Incomplete replies.** After any tool activity, including a tool result on its own, the task needs a later complete
reply. If none follows, it is `failed` and keeps the earlier text as partial output. A reply that only the child's
summary of the run holds does not count. A malformed event from the child also fails the task, even if a complete reply
follows it.

**Size limit.** Pi limits tool output to 50 KB and 2,000 lines. A reply, or a serialized batch, over either limit is not
truncated: the parent gets an error naming the limit and the complete results stay in the tool details.

**Cancellation.** Cancelling a call, quitting, reloading, or replacing the session stops the children and their ordinary
descendant commands. Queued tasks never start. Cleanup shares an eight-second deadline. If the extension cannot confirm
that commands stopped, the task is `failed` and says they may still be running. This includes a native package
installation that does not finish by the deadline; further remote package runs in the same Pi process wait for it to
finish. The task keeps the partial output and usage already received.

**Broken instruction pipe.** If writing the instructions or the task to a child fails, cleanup starts at once and has the
same deadline. The task is `failed` with `The instruction pipe failed`, or with the child's own exit error if it ended by
itself. It keeps the child's error output, partial output and usage. A child that stops reading but keeps its input open
may cause no write error, and then no cleanup starts.

## Results in the conversation

The conversation keeps a label for each call, with the agent and the title of each task, or its number if it has no
title. Once all calls of a parent turn have finished, one group shows their results in the order the calls were made, with
the outcome, usage and cost of each task and the start of its reply. Ctrl+O expands the labels to the original
instructions and the group to the full replies. A resumed session shows the same groups, including the results that an
interrupted turn had saved. This only concerns the display: replies to the model are neither held back nor changed.

If another extension changes a result, the group shows only the changed one. For a batch that is the combined result,
next to the status of each task, because it no longer tells reliably which reply belongs to which task.

TaskCrew shows a status or reply only as far as the saved records agree. Otherwise the group says that the individual task
statuses are unavailable, or marks a reply as partial or "completeness unknown". This detects records that are missing,
damaged or contradictory, but not forged ones: if an extension replaces a reply, removes its details and saves a false
record that is consistent in itself, nothing is left that could tell.

Two limits come from Pi:

- If a subagent call and a call to another tool have the same ID in one parent turn, the group starts with a warning. Pi's
  own conversation rows, `/tree` labels and HTML exports can then miss a result, show it twice or for the wrong call, or
  keep text that another extension replaced later. The group, the board and `/taskcrew` stay correct.
- In Pi's regular mode, expanding a group, redrawing the groups because a new one takes over replies, resizing, changing
  the theme and Pi's own command suggestions on a very small screen can clear the terminal's scrollback. Running and
  inspecting tasks does not, with one exception: if the parent calls another tool after an untitled task in the same
  reply, the label cannot wait and shows the expected number. If that task then does not run, correcting a label that has
  scrolled off clears the scrollback.

## Task numbers and limits

A line such as `Task 2 of 120 · #7` has the task's position among the tasks in the view, from the newest one, and its
number. The position can change. The number does not, and later tasks continue the numbering, also in a resumed session.
The board adds it to tasks that have no title or would otherwise look alike.

- **Tasks.** TaskCrew keeps up to 100 tasks in memory, plus any others that are still queued or running, and drops the
  oldest finished ones first. A dropped task stays in `/taskcrew` only if its history was saved. The session part of the
  list has all tasks with saved history on the current branch of the conversation, however many there are.
- **Tool calls.** For each task, TaskCrew keeps the latest 50 tool calls in memory, with up to 20,000 characters each of
  the arguments and the result. The counts include older calls, and the inspector says how many are unavailable. A saved
  history also has these older calls.
- **Nested calls.** Pi itself saves at most 256 calls that one tool call makes to other tools, without their full results.
  The inspector marks a history that lacks some as incomplete.
- **Times and levels.** Tool times are in whole seconds, and a saved history does not have them. The thinking level is the
  one that the child Pi reports, and until then the requested one.

Without an interactive terminal the tool works, and `/taskcrew` does nothing.

## Change the keys

To change the keys that select, confirm, scroll and go back, set `tui.select.up`, `tui.select.down`, `tui.select.confirm`,
`tui.select.pageUp`, `tui.select.pageDown` or `tui.select.cancel` in `keybindings.json` in the Pi agent directory, then
run `/reload`:

```json
{ "tui.select.up": ["up", "k"], "tui.select.down": ["down", "j"] }
```

This also changes Pi's other lists. The keys you set replace the default ones, so list those you want to keep: with
`"tui.select.cancel": "q"`, neither Escape nor Ctrl+C goes back. TaskCrew's own keys (Left, Right, Tab, F, H, P, L and S)
are fixed. If you set one of them for a `tui.select.*` action, that action wins, and the key hints no longer name the key
for TaskCrew's action. In a narrow or short terminal the hints name only the most important actions, but all keys work.

## Temporary files on Windows

On Windows, each run compiles a small launcher in a directory of its own under `%LOCALAPPDATA%\pi-subagents-compiler` and
removes it at the end. If that cannot be confirmed, the task is `failed`, even after a complete reply, which it then keeps
as partial output. If Pi was killed, the next start of Pi removes what is left, in the background and for eight seconds at
most. It leaves alone what a run still uses and what it cannot identify, and shows one count of the folders and links that
it could not verify or remove. If `pi-subagents-compiler` itself is a link, nothing behind it is removed.

Do not store files of your own in a run's directory. Once the extension has verified that the directory belongs to a run
and that nothing uses it any more, everything in it is disposable, including files that are added during the cleanup. A
link in it is removed, but not what it leads to.

You can leave the folders that the message at startup counts. Do not delete all of
`%LOCALAPPDATA%\pi-subagents-compiler`: links and anything you do not recognize in it can be somebody else's. To clean up,
close every Pi, including delegated ones that still run. Then delete only a real folder, not a link, whose name is a UUID
and that has a regular file `lease` in it with that name as its first line. A folder without that record, which an
interrupted start or cleanup can leave, is kept and can be counted at every start of Pi. If another Pi is just setting up
or cleaning up a run, the message can also appear once without anything being left over.

## Contribute

[ARCHITECTURE.md](ARCHITECTURE.md) explains the code, the checks and how to run them. Report problems in the
[issue tracker](https://github.com/xuansontrinh/pi-extensions/issues). Third-party notices are in
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
