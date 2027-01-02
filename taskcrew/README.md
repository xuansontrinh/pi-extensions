# TaskCrew

**One conversation. A whole crew.**

Ask [Pi](https://github.com/earendil-works/pi) to trace a bug, find the relevant tests and check the docs, all at once.
TaskCrew lets you follow the work without filling your chat with every search and command. Run crew members and
opt-in managed commands in the background while you keep chatting.

Each **crew member** is a Pi subagent. It starts a fresh **child session** in a separate Pi process. The crew shares
your project files, but not your chat history. Each member reports back to your conversation.

![Two crew members keep running while you change Crew member execution, chat and inspect their progress, then report back together](assets/demo.gif)

_Captured in Pi with a demo project and a scripted model._

- **Follow the work.** The crew board shows which crew members and commands are running, waiting or done.
- **Take a closer look.** Enter `/taskcrew` to inspect crew activity or command output while tasks run.
- **Set the ground rules.** Choose tools for each crew role, limit crew concurrency and decide whether to enable managed
  commands or save child sessions.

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

**1. Give your first crew member a role.** TaskCrew doesn't ship with any **agent profiles**. You define each role in a
Markdown file with a name, tools and instructions.

Save this profile as `~/.pi/agent/agents/scout.md`. Create the directory if needed. Your scout can read and search, but
can't edit files. By default, it uses your session's model.

```markdown
---
name: scout
description: Explores the code and reports what it finds.
tools: read, grep, find
---

You are a scout. Answer the question with the files and functions involved, and their line numbers. Do not guess.
```

**2. Send your scout out.** Start Pi in a project with TaskCrew loaded and ask:

> Use the scout agent to explain how this project starts. Name the files involved.

Look for `Dispatched crew member scout` in the chat. The crew board appears above the editor while the scout works. Its answer
comes back to the same conversation.

**3. Put the crew to work.** One profile is enough for all three tasks:

> Use three scout agents in parallel: one maps the tests, one finds where settings are loaded, and one lists the external
> services this project calls.

Enter `/taskcrew`, pick a task and press Enter to see what the scout has found. Inside TaskCrew, Escape takes you back.
In the conversation, Escape interrupts foreground work; background tasks keep running.

Want a reviewer with a different model, more tools or a guard? See [Agent profiles](#define-agents).

## Watch and inspect

<a id="the-live-board"></a>

### The crew board

![The crew board shows a background cart review and command, their task numbers and their progress](assets/board.png)

The crew board counts tasks by status. Rows show a stable task number, **Crew** or **Command**, elapsed time and **BG**
for background work. By default, the board lists running, failed and queued tasks. Crew rows also show activity and tool
call counts. Look for an action like "Run tests" or, if TaskCrew doesn't recognize the
action, the tool name. `▶` marks what runs now. Between tool calls, you see the one that finished last, with `✓` if it
succeeded or `✗` if it failed. On a small screen, the board drops columns and counts tasks that don't fit.

Want to keep finished tasks in view? In [Settings](#settings), under **Live board**, set **Board mode** to **Full**.

### The task list

![The task list shows the same two background tasks, with the crew member selected](assets/task-list.png)

Enter `/taskcrew` to see tasks newest first. Press Tab to switch between the current run and the whole session, or F to
filter by status. If there's only one task, `/taskcrew` opens it directly.

<a id="the-inspector"></a>

### The task inspector

![The command inspector shows the running command, its elapsed time, timeout and latest output](assets/inspector.png)

For a crew member, select a tool call and press Enter to see its arguments and result. The inspector also shows the
latest message, model, thinking level, token usage and cost. Press P to see the task instructions. For a managed command,
you see the full command, working directory, elapsed time, timeout and retained output instead. Compact previews mark
line breaks with `↵`. In the inspector, long commands wrap and keep their line breaks and spaces. Use PgUp and PgDn to
scroll between the command and its output.

Tasks keep running while you look. The inspector lets you move or cancel work, but it doesn't send messages to crew
members. Ask the main agent to [steer a task by number](#steer-or-cancel-a-task-by-number) instead. The inspector doesn't
show system instructions or private reasoning.

### Move work to the background

Direct crew calls start according to [Crew member execution](#settings). You can ask Pi to start a managed command in
the background, or press Alt+Down in chat to move all eligible foreground calls. Native Bash, other tools and pending
approvals don't move. Moving a crew batch moves the whole call, including queued crew members. It doesn't restart the
work or free a crew slot. The task list and inspector can move one call or cancel one task. Background work stays with the Pi session; Pi can ask you to stay or stop active background tasks before a session
change. Reloading or exiting stops them. See [Background completions](#background-completions) for what happens after
Pi receives the acknowledgement.

### Keyboard controls

| Key             | In the task list                                | In the task inspector                                        |
| --------------- | ----------------------------------------------- | ------------------------------------------------------------ |
| Up / Down       | Select a task                                   | Select a tool call                                           |
| Enter           | Inspect the task                                | Show or hide the arguments and result of the tool call       |
| Left / Right    |                                                 | Switch to the next newer or older task                       |
| Tab             | Switch between the current run and the session  |                                                              |
| F               | Filter by status                                |                                                              |
| H               |                                                 | Show all available tool calls or only the recent ones        |
| P               |                                                 | Show or hide the instructions                                |
| L               |                                                 | Open the list                                                |
| S               | Open the settings                               |                                                              |
| B               | Move the selected task's call to the background | Move this task's call to the background                      |
| X               | Request cancellation of the selected task       | Request cancellation of this task                            |
| Y / N           | Confirm or dismiss cancellation                 | Confirm or dismiss cancellation                              |
| PgUp / PgDn     | Scroll by a page                                | Scroll by a page                                             |
| Escape / Ctrl+C | Return to the conversation                      | Go back one step, and in the end to the list or conversation |

The keys to select, confirm, scroll and go back are Pi's own and [can be changed](#change-the-keys).

## Settings

![TaskCrew settings with the Crew member execution picker open and Background checked](assets/settings.png)

Enter `/taskcrew settings` or press S in the task list. In the Pi editor, type `/taskcr` and press Tab twice to complete
`/taskcrew settings`, then Enter to open it. Bare `/taskcrew` still opens the task list or inspector. Use Up and Down to
select a setting. Press Enter to change its value. In a picker, use Up and Down, then Enter to choose or Esc to cancel.
For numbers, Enter saves and Esc cancels. You don't need to reload.

- **Live board**: **Board mode**, **Visible tasks** and **Show first** update the crew board immediately.
- **Max concurrent crew members**: raise it to start queued crew members in order. Lowering it never stops running crew
  members. Commands don't use these slots.
- **Crew member execution**: **Background** by default, including for existing installations without this setting. Choose
  **Foreground** to keep waiting for final replies as before. Your choice controls new direct crew calls, single or batch,
  regardless of what the agent requests. It doesn't move or stop work already started.
- **Managed commands**: Off by default. See [Managed commands](#managed-commands) before enabling.
- **Auto-background commands**: Off by default. Choose 30 seconds, 1, 2 or 5 minutes, or a custom positive number of
  whole seconds. The delay starts when each new foreground command begins executing. It stays saved but inactive when
  managed commands are Off or unavailable, and doesn't change the execution timeout.
- **Background shortcut**: Alt+Down by default; choose Ctrl+Alt+B or Off instead.
- **Max batch size** and **Save child sessions** apply to the next delegation.
- **Retention (days)** takes effect when Pi starts and removes expired history.

The settings are in `taskcrew/settings.json` in the Pi agent directory, `~/.pi/agent/` by default. No tool call or
project file overrides them. This file has all the defaults, and each entry is optional:

```json
{
  "maxConcurrency": 4,
  "maxBatchSize": 8,
  "subagentExecution": "background",
  "history": { "enabled": false, "retentionDays": 14 },
  "board": { "mode": "compact", "maxTasks": "auto", "order": "active" },
  "commands": { "enabled": false, "autoBackgroundSeconds": "off" },
  "backgroundShortcut": "alt+down"
}
```

| Setting                          | Values                                | Meaning                                                                                 |
| -------------------------------- | ------------------------------------- | --------------------------------------------------------------------------------------- |
| `maxConcurrency`                 | positive integer                      | Crew members running at once in a session. Others wait in first-in, first-out order.    |
| `maxBatchSize`                   | positive integer                      | Crew members per call. A larger batch is rejected before any task starts.               |
| `subagentExecution`              | `"background"`, `"foreground"`        | Crew member execution for direct calls.                                                 |
| `history.enabled`                | `true`, `false`                       | Whether new child sessions are [saved on this computer](#history-and-privacy).          |
| `history.retentionDays`          | positive integer                      | [How long](#retention) a saved session is kept after its task ended.                    |
| `board.mode`                     | `"compact"`, `"full"`                 | Whether the board only counts completed and cancelled tasks, or lists them too.         |
| `board.maxTasks`                 | `"auto"`, `3`, `5`, `8`, `10`         | The most tasks on the board. `"auto"` allows 2 to 10, depending on the terminal height. |
| `board.order`                    | `"active"`, `"newest"`                | Whether running and failed tasks come first, or the newest ones.                        |
| `commands.enabled`               | `true`, `false`                       | Opt in to [managed commands](#managed-commands) when compatible.                        |
| `commands.autoBackgroundSeconds` | `"off"` or positive whole seconds     | How long to wait from execution before moving a foreground command to the background.   |
| `backgroundShortcut`             | `"alt+down"`, `"ctrl+alt+b"`, `"off"` | Shortcut for moving eligible calls to the background.                                   |

You can also edit the file yourself, or link it to one that you keep elsewhere. Run `/reload` afterwards. A change in the
settings view keeps everything else in the file. If the file is invalid, or other users can change it, the view shows the
error and changes nothing until you have corrected it.

**Settings file trust is separate from Pi's project trust.** TaskCrew checks ownership and write access, including the
target of a linked settings file. If it cannot trust the file, it warns once in Pi (on stderr without a UI) and refuses
managed commands and output reads for the rest of the session. Select **Managed commands** in settings to see the reason.
TaskCrew protects its own directory but does not fix permissions on your settings file.

Review the file, especially `commands.enabled`. Verify the owner and any links, and remove other users' write access
(including access granted by an ACL). On Unix, `chmod go-w` on the reviewed file removes group and other write bits.
You can save other changes after repair, but permissions alone cannot prove who wrote the opt-in. Run `/reload` or
restart Pi to have TaskCrew check the file again before using managed commands.

## Managed commands

`taskcrew_command` runs one non-interactive local command from the session's working directory. It does not use a crew
slot. The default execution timeout is 120 seconds; the optional `timeout` is in seconds. By default the caller waits
for a final result. With `background: true`, or when a running command is moved, the caller receives its task number
and status instead. Moving does not restart the command or change its timeout. Reaching the deadline reports **Failed**
with the timeout reason. Partial output remains available in the inspector. Stopping a command yourself reports
**Cancelled** unless cleanup fails.

Enabling **Managed commands** in settings asks for confirmation, with **Cancel** selected first. Only **Enable** saves
On. If the warnings and choices don't fit, enlarge the terminal first. Setting `commands.enabled` to `true` in trusted
settings also opts in; the obsolete `commands.permission` and `managePiBash` keys are ignored.
In a compatible session, TaskCrew can run local commands without asking you to approve each one. Bash-only policies may
not apply: don't enable this if you depend on them, a remote backend or separate isolation.

Managed commands require a compatible local Pi terminal with native Bash active and a trusted project. They are
unavailable in RPC, print or JSON mode, restricted helpers, and when TaskCrew detects custom Bash or can't verify required
protections. TaskCrew never wraps Pi's `bash`, `!` or `!!`, and cannot move their executions. Applicable Pi tool hooks
still apply to calls and results from `taskcrew_command` and `taskcrew_output`, including the acknowledgement when a
command moves. TaskCrew validates the final command after hook edits and refuses to launch if ownership cannot be
established. Never retry a refusal through another tool, whether Bash or `taskcrew_command` denied the command.

Pi alone decides which tools are active, including on startup, resume, `/tree` and `/reload`. Saving **On** takes
immediate effect in a compatible session, but does not activate tools Pi omitted. A saved **On · Unavailable** preference
applies when the session becomes compatible.

Saving **Off** immediately blocks new managed commands and output reads, including calls from other tools. The next
standard model request omits both tools and the command guidance, even if Pi still lists the tools as active. TaskCrew
doesn't rewrite Codemode-only listings, replacement prompts or earlier messages, so they may still mention the tools.
Existing tasks continue: you can still inspect or cancel them locally and receive completion notices. The main agent
can also [request cancellation by task number](#steer-or-cancel-a-task-by-number) without gaining access to command output.

### Output limits and retention

The inspector keeps the latest **2,000 lines or 50 KiB**, whichever limit is reached first. Automatic excerpts are at
most **5 lines or 500 characters** on success and **15 lines or 1,500 characters** on failure. `taskcrew_output` reads
retained output by `task` number in its originating session and branch only. Omit `offset` for the latest lines or pass
a one-based line offset to start earlier; `limit` can request up to **100 lines**, with at most **8,000 characters** per
response. Pages identify the task, status, line range and total, and report truncation, missing output and the next offset
when available.

Only on overflow, TaskCrew tries to keep the beginning in private temporary storage, up to **10 MiB per command** and
**100 MiB per session**. It evicts the oldest completed logs first, but never evicts active logs. At capacity, or if private
storage cannot be assured, logging stops without stopping execution. The inspector and results distinguish a truncated
view from missing earlier output and gaps. Logs are removed at session shutdown; a later overflow checks for abandoned
logs whose owners are gone. TaskCrew does not keep permanent command history. Pi can still save the tool call
and its response in the conversation.

TaskCrew does not scan or redact secrets. Local output, temporary logs and [background completion messages](#background-completions)
can contain sensitive output outside Pi's tool-result filters.

## Background completions

A background acknowledgement is not a final result. When a direct crew or managed command call settles, TaskCrew
reports it once and asks Pi to start a follow-up when Pi is idle on the originating branch in the live session. Nearby
results can share one notice. TaskCrew tells the main agent to continue independent work or end its turn, not to sleep, poll status,
or repeatedly check files while waiting. Work that depends on the result must wait for the final result.

The notice is automated task data, not a user message or new authorization. For calls made through another tool, that
tool decides what to share; TaskCrew does not send an independent notice.

The live model receives verified crew replies in batch order and bounded command excerpts, not full command logs.
Grouped command excerpts share a **3,000-character** limit and prioritize failures. Chat, `/tree`, Pi's native summaries
and resumed sessions use the terminal-safe text saved in the conversation. The original formatting is available only
to model requests in the live TaskCrew session; TaskCrew saves no extra copy. This does not change what an opted-in
child session records.

With TaskCrew loaded, missing or changed completion evidence means the model and task inspector show only verifiable
status and an unavailable-reply notice. Reopening does not restart tasks or resend notices. Existing session files are
not rewritten: older notices may lack enough evidence to verify their output or still contain raw terminal controls
in Pi's native views. TaskCrew's chat renderer still protects those rows.

**Reloading while a notice is pending.** Pi can queue an internal `/taskcrew` command with a random identifier,
never the task result. TaskCrew ignores stale commands it receives after reload. If Pi renames `/taskcrew`, TaskCrew's
input hook can catch the old name only if no extension claims it. Pi runs matching slash commands before input hooks,
so another extension can receive the queued command instead. If the reload removes TaskCrew entirely, Pi may send the
command and identifier to the model as a prompt. We observed this last case only in a controlled simulation, not in
normal use.

### Query automatic resumption

Other extensions can check whether TaskCrew owes the current conversation an automatic follow-up:

```ts
let willResume = false;
pi.events.emit("background:will-resume", {
  sessionId: ctx.sessionManager.getSessionId(),
  respond: (answer: { willResume: true }) => {
    if (answer?.willResume === true) willResume = true;
  },
});
```

TaskCrew calls `respond({ willResume: true })` synchronously while that live session's active branch is due a result.
This covers execution after acknowledgement and completed results awaiting delivery, including failed or cancelled
work that will still be reported. Otherwise TaskCrew stays silent. Check again at each decision point: the answer
neither starts a turn nor says the work succeeded.

## History and privacy

By default, **Save child sessions** is off. Your conversation keeps each task's instructions and final result, but you
lose the detailed activity when Pi exits.

Want to check a crew member's tool calls and messages after a restart? Turn on **Save child sessions** under **History**
in `/taskcrew settings`. Each new task saves a native Pi session in `taskcrew/history/` in the Pi agent directory. You
can inspect it on any branch of the conversation that includes the task. Forks share the same files.

Before you turn it on:

- **The files can hold private data**: the inputs and results of tools, including file contents and command output, and
  reasoning that the task inspector never shows. They are not encrypted.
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
"History expired", and keeps its instructions and final result. An empty `.expired` file stays in the directory to tell
this from a session that is missing for another reason.

A session that was interrupted counts from its last activity. It is removed only once the processes that used it are
certain to be gone, and is otherwise kept for a later start. Two kinds are never removed: those with only the parent
process on record, for example because Pi was killed right after the start of the task, or the Windows launcher could not
record the child, and those whose record is damaged. To remove such leftovers, or all history at once, close every Pi and
delete `taskcrew/history/`. Their tasks then show "History missing".

## Troubleshooting

**Agent profiles**

- **`Unknown agent`**: check the profile's `name`, not just the filename. Look for a `.md` file in `~/.pi/agent/agents/`
  or `.pi/agents/`. If TaskCrew skipped the file, look under `Skipped files` for the reason.
- **`requires user approval`**: a project profile needs explicit trust or your approval. See
  [Trust and permissions](#trust-and-permissions).
- **`unsupported tool`**: check `tools` against the built-in tools in [Agent profiles](#define-agents).

**Tasks**

- **A size-limit error**: ask the crew member for a shorter reply or split the batch.
- **A task `failed` with a cleanup warning**: if it says that commands may still be running, stop them yourself.
- **A task fails because its session cannot be written**: the history directory was removed or became read-only while it
  ran. Start the task again, or turn off **Save child sessions**.

**Settings and history**

- **`taskcrew/settings.json` errors**: correct the file by hand; see [Settings](#settings) for the values it accepts.
- **`another Pi is saving the settings`**: try again. If no other Pi is, one was killed while it saved them: remove the
  `.lock` file that the message names.
- **A changed settings file has no effect**: run `/reload`. Only changes in the settings view apply at once.
- **`one or more tasks of this call run without saving their history`**: the message gives the reason, such as settings
  that other users can change, a link in place of `taskcrew/`, or a `taskcrew/` that cannot be opened. Correct it, then
  run `/reload`. The tasks themselves are not affected.
- **`could not check or remove the history`**: the record next to a session is damaged. TaskCrew keeps both; see
  [Retention](#retention).
- **"History incomplete" or "History missing"**: some of the saved activity was cut off, or the file is gone. The final
  result in the conversation is not affected.
- **`subagents.json` and `subagents/history/`**: TaskCrew neither reads nor removes these files of its earlier versions.

**Windows**

- **`leftover compiler folder(s)` at startup**: harmless; see [Temporary files on Windows](#temporary-files-on-windows).

## Reference

- [Agent profiles](#define-agents), with [required extensions](#require-pi-extensions)
- [Trust and permissions](#trust-and-permissions)
- [Call the tool](#call-the-tool): input, results, limits and cancellation
- [Results in the conversation](#results-in-the-conversation)
- [Task numbers and limits](#task-numbers-and-limits)
- [Change the keys](#change-the-keys)
- [Temporary files on Windows](#temporary-files-on-windows)

<a id="define-agents"></a>

## Agent profiles

An agent profile is a Markdown file with YAML frontmatter. Put it in `~/.pi/agent/agents/` for all your projects or in
`.pi/agents/` for just one project. TaskCrew reads only `.md` files. Here's a project profile for `.pi/agents/reviewer.md`:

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
| `name`          | yes      | The name Pi uses to select this profile.                                                                                |
| `description`   | yes      | What the crew member does.                                                                                              |
| `model`         | no       | `provider/id`. Defaults to the parent session's model.                                                                  |
| `thinkingLevel` | no       | `off`, `minimal`, `low`, `medium`, `high`, `xhigh` or `max`. Defaults to the parent session's level. There is no alias. |
| `tools`         | no       | Comma-separated string or list of built-in tools: `read`, `bash`, `edit`, `write`, `grep`, `find`, `ls`, `powershell`.  |
| `extensions`    | no       | [Required Pi extensions](#require-pi-extensions), as a YAML list of non-empty source strings.                           |

- Omit `tools` to give the crew member no tools. TaskCrew rejects wildcards, `+name`/`-name` selections and unknown names.
- TaskCrew appends the text below the frontmatter to the child's system prompt instead of Pi's project or global
  `APPEND_SYSTEM.md`. If you leave the body empty, Pi looks for that file as usual.
- A project profile takes precedence over a global profile with the same name. An invalid `extensions` declaration in a
  named project profile prevents fallback to the global profile.
- TaskCrew skips unreadable files and invalid frontmatter. If a call names an unknown profile, the error lists available
  profiles and explains why files were skipped.
- TaskCrew doesn't read profiles from other tools such as Claude Code. To reuse one, copy the file and adapt its
  frontmatter to the fields above.

Each crew member starts with a fresh conversation and the profile's instructions and tools. Pi's project instructions
(`AGENTS.md`) still apply. Your other extensions, MCP, skills and prompt templates aren't loaded. TaskCrew never passes
profile instructions in arguments, environment variables or temporary files.

**This is not a sandbox.** A crew member with `bash`, `powershell`, `edit` or `write` can change files, even if the
profile says not to.

### Require Pi extensions

An agent profile can require extensions, such as a guard that blocks certain tool calls. Put `extensions` in the
profile's frontmatter, not in the tool arguments:

```yaml
extensions:
  - ./guard.ts
  - /absolute/path/to/local-pi-package
  - npm:@example/pi-guard@1.2.3
  - git:github.com/example/pi-guard@v1
```

Relative paths start at the profile's directory. Pi resolves local files, directories and remote package sources
(such as npm and Git), installing and caching remote packages as it does for `pi --extension`. Only enabled extension
entry points are forwarded, not the package's skills, prompt templates or themes. Pi's built-in extension sources
are not accepted. Pin remote sources to versions or commits you have reviewed.

A missing or empty source, an installation failure, or a child loader or factory failure stops that task before the
model runs. Other tasks in the batch can still finish. Loading a guard is not a sandbox or proof that its later hooks
work. All crew members run in Pi's RPC mode. Use guards that can run unattended: a request for `confirm`, `select`,
`input` or `editor` fails the task, even during startup. One-way UI updates are ignored.

Another Pi extension can check for this feature after initialization, for example in `session_start`:

```ts
let supportsAgentExtensions = false;
pi.events.emit("subagents:capabilities", {
  respond: ({ agentExtensions }: { agentExtensions?: boolean }) => {
    supportsAgentExtensions = agentExtensions === true;
  },
});
```

The response is synchronous. If no extension responds, assume agent profiles can't require extensions.

## Trust and permissions

Global profiles don't need approval. To use a project profile, Pi must have an explicit trust decision on record for the
project or you must approve the profile when prompted. Implicit trust isn't enough. Non-interactive sessions refuse
project profiles without explicit trust.

The one-time approval prompt lists absolute local paths and declared remote sources. Check them carefully: Pi may download
and install packages, and install scripts and extensions can run code with your permissions. If you decline or can't give
any required approval, no task in that batch resolves or installs its required extensions, and none starts.

## Call the tool

In chat, just ask Pi to give your crew a task. The model calls TaskCrew's `subagent` tool. If you're writing a prompt,
skill or extension, use the profile's `name` as `agent`. Here's a single task:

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

`model` and `thinkingLevel` resolve independently: the task, then the agent profile, then the parent session. The crew
member doesn't see the optional `title`. Put all instructions in `task`. Don't combine `agent`/`task` with `tasks`.

For direct calls, the [Crew member execution setting](#settings) determines whether the caller receives a numbered
acknowledgement or waits for final results. For nested calls from another tool, `background: true` requests an
acknowledgement; omitting it or passing `false` waits for final results. Either mode applies to the whole batch.
An acknowledgement looks like `{"background":true,"tasks":[{"number":12,"status":"running"}]}`. See
[Background completions](#background-completions) for delivery of final results.

**Foreground results.** A single task returns the crew member's final reply exactly as written. A batch returns a JSON array in input
order, one object per task with `agent` and `status` (`completed`, `failed` or `cancelled`), plus `output` (the reply)
or `error`. One failing task does not discard the others. An unknown agent name fails only its own task in a batch.

**Incomplete replies.** After any tool activity, including a tool result on its own, the task needs a later complete
reply. If none follows, it is `failed` and keeps the earlier text as partial output. A reply that only the child's
summary of the run holds does not count. A malformed event from the child also fails the task, even if a complete reply
follows it.

**Size limit.** Foreground tool results are limited to 50 KB and 2,000 lines. A reply or serialized batch over either
limit is not truncated: the parent gets an error naming the limit and the complete results stay in the tool details.
Automatic [background completions](#background-completions) deliver verified crew replies without these tool-result
limits or the command excerpt limits.

**Cancellation.** Cancelling a call, quitting, reloading, or replacing the session stops the children and their ordinary
descendant commands. Queued tasks never start. Cleanup shares an eight-second deadline. If the extension cannot confirm
that commands stopped, the task is `failed` and says they may still be running. This includes a native package
installation that does not finish by the deadline; further remote package runs in the same Pi process wait for it to
finish. The task keeps the partial output and usage already received.

**Broken instruction pipe.** If writing to a child's RPC pipe fails, cleanup starts at once and has the
same deadline. The task is `failed` with `The instruction pipe failed`, or with the child's own exit error if it ended by
itself. It keeps the child's error output, partial output and usage. A child that stops reading but keeps its input open
may cause no write error, and then no cleanup starts.

### Steer or cancel a task by number

Ask the main agent to steer or cancel a specific TaskCrew task. It calls `taskcrew_control` with the number from the
launch acknowledgement, for example:

- `{"task":12,"action":"steer","message":"Check the freight totals too."}` sends new instructions to a ready, running
  crew member. Commands, queued or starting crew members, and finished tasks cannot be steered.
- `{"task":12,"action":"cancel"}` requests cancellation of a queued or running crew member or managed command. Omit
  `message` when cancelling. The acknowledgement doesn't mean the task stopped; the final result reports whether
  cancellation succeeded or cleanup failed. Repeating a cancellation request does not change the outcome.

The main agent can only control tasks it launched directly in this live session on the current branch. Calls through
other tools, restricted helpers, work launched indirectly, and restored history cannot use this control. Pi must
include the control tool in its tool selection. Other tasks in the batch are unaffected.

Steering doesn't restart the crew member or interrupt its current tool calls. The receipt says whether Pi **queued** the
message for a later model call after the tools finish or an **extension handled** it. Neither receipt means the crew
member acted on the message. If Pi doesn't confirm a steer, there is no guarantee it received or queued it.

TaskCrew doesn't copy steering text into control receipts or its own logs. Pi may retain the text in the parent
conversation and in [optional child history](#history-and-privacy).

## Results in the conversation

The single task above appears in chat as `Dispatched crew member scout — Session checks` once it starts. Each task in a parallel batch gets its
own label, too. Without a title, you'll see the task number instead.

Once all calls in a parent turn finish, TaskCrew groups foreground crew and command results in call order. Background
acknowledgements stay separate. Crew rows show usage, cost and the start of the reply. Command rows show elapsed time,
exit code when available and a short output excerpt. Press Ctrl+O to see the original crew instructions, full crew
replies and expanded excerpts. Resume a session and you'll see the same groups, including results saved before an interruption.
Grouping only changes the display. It doesn't delay or change replies to the model.

If another extension changes a result, the group shows only the changed one. For a batch that is the combined result,
next to the status of each task, because it no longer tells reliably which reply belongs to which task.

TaskCrew shows a status or reply only as far as the saved records agree. Otherwise the group says that the individual task
statuses are unavailable, or marks a reply as partial or "completeness unknown". This detects records that are missing,
damaged or contradictory, but not forged ones: if an extension replaces a reply, removes its details and saves a false
record that is consistent in itself, nothing is left that could tell.

Two limits come from Pi:

- If a crew or managed command call shares an ID with a tool outside the group in one parent turn, the group warns. Pi's
  own conversation rows, `/tree` labels and HTML exports can then miss a result, show it twice or for the wrong call, or
  keep text that another extension replaced later. The group, the crew board and `/taskcrew` stay correct.
- In Pi's regular mode, expanding a group, redrawing the groups because a new one takes over replies, resizing, changing
  the theme and Pi's own command suggestions on a very small screen can clear the terminal's scrollback. Running and
  inspecting tasks does not, with one exception: if the parent calls another tool after an untitled task in the same
  reply, the label cannot wait and shows the expected number. If that task then does not run, correcting a label that has
  scrolled off clears the scrollback.

## Task numbers and limits

A line such as `Task 2 of 120 · #7` has the task's position among the tasks in the view, from the newest one, and its
number. The position can change. The number does not, and later tasks continue the numbering, also in a resumed session.
The crew board and task list show this same number.

- **Tasks.** TaskCrew keeps up to 100 tasks in memory, plus any others that are still queued or running, and drops the
  oldest finished ones first. A dropped task stays in `/taskcrew` only if its history was saved. The session part of the
  list has all tasks with saved history on the current branch of the conversation, however many there are.
- **Tool calls.** For each task, TaskCrew keeps the 50 tool calls that started last in memory, and any older ones that are
  still running, with up to 20,000 characters each of the arguments and the result. The inspector shows the last four, and
  H shows all that are available. An older call leaves the inspector when it finishes, unless the task's history is saved.
  The counts always include every call, and the inspector says how many are unavailable.
- **Commands.** TaskCrew recognizes common Bash and PowerShell commands from their text, without running anything. A Bash
  command can also change the directory first and shorten its output, as in `cd app && npm test | tail -20`. If it does
  something else too, as in `npm test && ./publish.sh`, or is unclear, you see only the tool name. Press Enter on the tool
  call in the inspector to see the whole command.
- **Nested calls.** Pi itself saves at most 256 calls that one tool call makes to other tools, without their full results.
  The inspector marks a history as incomplete if it lacks some, or if one has no arguments or had not finished.
- **Times and levels.** Tool times are in whole seconds. For calls that TaskCrew did not time itself, such as those in a
  saved history, they are what Pi measured, and blank if Pi saved none. The thinking level is the one that the child Pi
  reports, and until then the requested one.

Without an interactive terminal, `subagent` still works subject to its trust checks, but the managed tools and interactive
`/taskcrew` views are unavailable.

## Change the keys

To change the keys that select, confirm, scroll and go back, set `tui.select.up`, `tui.select.down`, `tui.select.confirm`,
`tui.select.pageUp`, `tui.select.pageDown` or `tui.select.cancel` in `keybindings.json` in the Pi agent directory, then
run `/reload`:

```json
{ "tui.select.up": ["up", "k"], "tui.select.down": ["down", "j"] }
```

This also changes Pi's other lists. The keys you set replace the default ones, so list those you want to keep: with
`"tui.select.cancel": "q"`, neither Escape nor Ctrl+C goes back. TaskCrew's own keys (Left, Right, Tab, F, H, P, L, S, B, X, Y and N)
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
