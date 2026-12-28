# TaskCrew

A Pi extension that adds a `subagent` tool. The parent delegates a task, or a parallel batch of tasks, to agents that
each run in a separate Pi process with a fresh conversation. The extension coordinates execution and shows progress in
the terminal. Roles, prompts, workflows and decisions belong to the caller (a skill such as Loopwright); see
[ARCHITECTURE.md](ARCHITECTURE.md) for the boundary.

The extension ships no agents, prompts, skills or workflow presets. It runs the agents you supply.

## Install

Pi loads `index.ts` directly; there is no build step.

```sh
npm --prefix taskcrew ci
mkdir -p ~/.pi/agent/extensions
ln -s "$PWD/taskcrew" ~/.pi/agent/extensions/taskcrew
```

Restart Pi or run `/reload`. For a trial without installing, start Pi with `pi -e ./taskcrew/index.ts`. The extension
needs Pi 1.10.0 or later; Pi supplies its own packages at runtime.

## Define agents

An agent is a Markdown file with YAML frontmatter. Put it in `~/.pi/agent/agents/` (every project) or `.pi/agents/` in a
project. Only files ending in `.md` are read.

```markdown
---
name: scout
description: Finds the code a change touches.
model: acme/fast
thinkingLevel: high
tools: read, grep, find
---

You are a scout. Report the files and functions involved, with line numbers. Do not change anything.
```

| Field           | Required | Meaning                                                                                                                 |
| --------------- | -------- | ----------------------------------------------------------------------------------------------------------------------- |
| `name`          | yes      | The name the parent passes as `agent`.                                                                                  |
| `description`   | yes      | What the agent is for.                                                                                                  |
| `model`         | no       | `provider/id`. Defaults to the parent session's model.                                                                  |
| `thinkingLevel` | no       | `off`, `minimal`, `low`, `medium`, `high`, `xhigh` or `max`. Defaults to the parent session's level. There is no alias. |
| `tools`         | no       | Comma-separated string or list of built-in tools: `read`, `bash`, `edit`, `write`, `grep`, `find`, `ls`, `powershell`.  |
| `extensions`    | no       | [Required Pi extensions](#require-pi-extensions), as a YAML list of non-empty source strings.                           |

A nonblank Markdown body is appended to the child's system prompt instead of Pi's project or global
`APPEND_SYSTEM.md`. A blank body leaves Pi's normal discovery in place.

- With no `tools` field the agent gets no tools. Wildcards, `+name`/`-name` selections and unknown names are rejected.
- A file that cannot be read or has invalid frontmatter is skipped. If a call names an agent that was not found, the
  error lists the agents that were, then each skipped file with the reason. A long list of skipped files is cut; a file
  named after the agent, such as `scout.md` for `scout`, comes first.
- A project agent with the same name as a global one replaces it. An invalid `extensions` declaration on a named
  project agent does not fall back to the global agent.

Each child starts with a fresh conversation, the agent's instructions and its tools. Automatic user extension discovery,
MCP, skills and prompt templates are disabled. Nonblank instructions use the bundled receiver, which confirms the
handoff before the runner sends the task. The instruction text is never passed in arguments, environment variables,
or temporary files. Pi's normal project instructions (`AGENTS.md`) still apply. This is not a sandbox: an agent with
`bash`, `edit` or `write` can change files.

### Require Pi extensions

Put `extensions` in the agent file, not in the tool arguments. Omit it or use `[]` for the default isolation. For example:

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
model runs. Other tasks in the batch can still finish. Both JSON and RPC children can run guards that block `tool_call`,
but loading a guard is not a sandbox or proof its later hooks work. Use guards that can run unattended: an RPC request
for `confirm`, `select`, `input` or `editor` fails the task, even during startup. One-way UI updates are ignored;
JSON mode keeps Pi's native non-interactive UI behavior.

Agent-file extensions are supported starting with the TaskCrew revision that implements
[issue #25](https://github.com/xuansontrinh/pi-extensions/issues/25), on Pi 1.10.0 and later. A parent Pi extension can
check after initialization (for example in `session_start`):

```ts
let supportsAgentExtensions = false;
pi.events.emit("subagents:capabilities", {
  respond: ({ agentExtensions }: { agentExtensions?: boolean }) => {
    supportsAgentExtensions = agentExtensions === true;
  },
});
```

The response is synchronous. If no extension responds, treat agent-file extensions as unsupported.

### Use a Loopwright role

Loopwright's roles are Claude Code agents; the extension does not read them. To use one, copy the file to the agents
directory and adapt its frontmatter by hand: keep `name` and `description`, write `tools` as the lowercase names above,
set `model` as `provider/id` and, if wanted, `thinkingLevel`. Keep the body as it is.

## Call the tool

One task:

```json
{ "agent": "scout", "task": "Find where sessions are validated.", "model": "acme/slow", "thinkingLevel": "low" }
```

A parallel batch, in which each task may override `model` and `thinkingLevel` on its own:

```json
{
  "tasks": [
    { "agent": "scout", "task": "Review auth" },
    { "agent": "scout", "task": "Review billing" }
  ]
}
```

`model` and `thinkingLevel` resolve independently: the task, then the agent definition, then the parent session. Do not
combine `agent`/`task` with `tasks`. A task can also have a short `title` for the display, which its agent does not get.

**Results.** A single task returns the agent's final reply exactly as written. A batch returns a JSON array in input
order, one object per task with `agent` and `status` (`completed`, `failed` or `cancelled`), plus `output` (the reply)
or `error`. One failing task does not discard the others. An unknown agent name fails only its own task in a batch.

**Incomplete replies.** After any tool activity, including a tool result on its own, the task needs a later complete
reply. If none follows, it is `failed` and keeps the earlier text as partial output. A reply that only the child's
summary of the run holds does not count. A malformed event from the child also fails the task, even if a complete reply
follows it.

**Size limit.** Pi limits tool output to 50 KB and 2,000 lines. A reply, or a serialized batch, over either limit is not
truncated: the parent gets an error naming the limit and the complete results stay in the tool details.

**Cancellation.** Cancelling a call, quitting, reloading, or replacing the session closes the instruction pipe and
stops the children and their ordinary descendant commands. Queued tasks never start. Cleanup shares an eight-second
cancellation deadline. If the extension cannot confirm that commands stopped, the task is `failed` and says they may
still be running. This includes a native package installation that does not finish by the deadline; further remote
package runs in the same Pi process wait for it to finish. The task keeps partial output and usage from complete
records already received, even if the last record has no trailing newline.

**Broken instruction pipe.** If writing the instructions or the task to a child fails, cleanup starts at once and has the
same deadline as a cancellation. The task is `failed` with `The instruction pipe failed`, or with the child's own exit
error if it ended by itself. It keeps the child's error output, partial output and usage, and says so if commands may
still be running. A child that stops reading but keeps its input open may cause no write error, and then no cleanup
starts.

**Windows compiler files.** On Windows, each run compiles a small launcher in a directory of its own under
`%LOCALAPPDATA%\pi-subagents-compiler` and removes it at the end. If that cannot be confirmed, the task is `failed`, even
after a complete reply, which it then keeps as partial output. If Pi was killed, the next start of Pi removes what is
left, in the background and for eight seconds at most. It leaves alone what a run still uses and what it cannot
identify, and shows one count of the folders and links that it could not verify or remove. If `pi-subagents-compiler`
itself is a link, nothing behind it is removed.

Do not store files of your own in a run's directory. Once the extension has verified that the directory belongs to a run
and that nothing uses it any more, everything in it is disposable, including files that are added during the cleanup. A
link in it is removed, but not what it leads to. This applies only to verified directories: the enclosing
`pi-subagents-compiler` folder and any directory or link directly in it that the extension cannot identify are kept.

## Configure limits

Create `taskcrew/settings.json` in the Pi agent directory (`~/.pi/agent/` by default). Both settings are positive
integers and only the user sets them; the parent model cannot.

```json
{ "maxConcurrency": 4, "maxBatchSize": 8 }
```

- `maxConcurrency`: subagents running at once across all calls in a parent session (default 4). Extra tasks queue in
  first-in, first-out order.
- `maxBatchSize`: tasks per call (default 8). A larger batch is rejected before any task starts.

## Trust and permissions

Global agents are always available. A project agent runs only if Pi has an explicit trust decision recorded for the
project, or you approve it in a prompt. Pi's implicit trust is not enough, and a non-interactive session refuses a
project agent that has no explicit trust. The one-time approval lists absolute local paths and the declared remote
sources. Review them before approving: packages may be downloaded and installed, and install scripts and extensions can
execute code with your permissions. If any agent's required approval is refused or unavailable, no task in that batch
resolves or installs its required extensions, and none launches.

## Watch and inspect

While tasks run, a board above the editor counts the tasks of the run by status and lists the running, failed and queued
ones, newest first within each status, with their live tool activity, number of tool calls and elapsed time. In a narrow
or short terminal it leaves out the agent, then uses two rows or a shorter one for each task, and counts the tasks that
do not fit. Token usage, cost, thinking level and model are in `/taskcrew`. The thinking level shows what the child Pi
process reports. Until it reports a level, the display shows the requested level.

The conversation keeps a label for each call, with the agent and the title of each task, or its number if it has no
title. A task that needs a number gets its label, and the calls after it theirs, once it is certain to run, for example
after an approval. Once all calls of a parent turn have finished, one group shows their results in the order the calls were made,
with the outcome, usage and cost of each task and the start of its reply. Ctrl+O expands the labels to the original
instructions and the group to the full replies. A resumed session shows the same groups, including the results that an
interrupted turn had saved. This only concerns the display: replies to the parent model are neither held back nor
changed.

If another extension changes a result, the group shows only the changed one. For a batch that is the combined result,
next to the status of each task, because it no longer tells reliably which reply belongs to which task. The status,
usage and cost stay those of the task itself, even if the extension copies details between identical calls.

For this, the session holds a record of how each call ended, without the reply. The group uses it only if the reply, the
call's own details and, without those, the agent, title, task, model and thinking level that the parent asked for agree
with it. Otherwise it shows the reply once, says that the individual task statuses are unavailable and counts the call as
neither completed nor failed.

A saved value that cannot be read, because another extension replaced it with a property that throws, does not stop the
display. It proves nothing, and the other values still have to agree. If it is the mark that tells an error from a
success, the status is shown only if the reply and one of the two are on record together. If it is the list of results
that a group shows, that group stays empty. Its turn is shown by the next group, or by a new one once the next parent
turn ends or the session is resumed. A group that is already on screen keeps its replies until it is redrawn. When a
new group takes them over, all groups are redrawn, so that each reply is still shown once.

Replies are checked apart from the statuses. If they are the ones on record, and the call's own details do not
contradict that, replies and errors over the size limit are still shown without statuses, and so is the partial reply of
a single task that failed or was cancelled. A reply is marked as partial only if that is certain. In a batch over the
limit, one that came without an error is marked "completeness unknown", because a cancelled task may have left it.

All this detects records that are missing, damaged or contradictory, but not forged ones: if an extension replaces a
reply, removes its details and saves a false record that is consistent in itself, nothing is left that could tell.

If a subagent call and a call to another tool have the same ID in one parent turn, the group starts with a warning. Pi
matches results to its own conversation rows, `/tree` labels and HTML exports by that ID alone. These can then miss a
result, show it twice or for the wrong call, or keep text that another extension replaced later. The extension cannot
correct them, but the group, the area above the editor and `/taskcrew` stay correct.

In Pi's regular mode, expanding a group, redrawing the groups because a new one takes over replies, resizing, changing
the theme and Pi's own command suggestions on a very small screen can clear the terminal's scrollback. Running and
inspecting tasks does not, with one exception: if the parent calls another tool after an untitled task in the same reply,
the label cannot wait and shows the expected number. If that task then does not run, correcting a label that has scrolled
off clears the scrollback.

Run `/taskcrew` in the interactive terminal to open a read-only list of the tasks, or the task itself if there is only
one. In the list, Up and Down select, Enter inspects, Tab switches between the current run and the session, and F filters
by status. In the view of a task, with Pi's default shortcuts:

| Key             | Action                                                 |
| --------------- | ------------------------------------------------------ |
| Left / Right    | Switch to the next newer or older task                 |
| Up / Down       | Select a tool call                                     |
| Enter           | Show or hide the arguments and result of the tool call |
| H               | Show all available tool calls or only the recent ones  |
| PgUp / PgDn     | Scroll by a page                                       |
| P               | Show or hide the instructions                          |
| L               | Open the list                                          |
| Escape / Ctrl+C | Go back one step, and in the end to the parent         |

Going back never stops a task. The keys to select, confirm, scroll and go back are Pi's own, in the list as well as in the
view of a task. To change them, set `tui.select.up`, `tui.select.down`, `tui.select.confirm`, `tui.select.pageUp`,
`tui.select.pageDown` or `tui.select.cancel` in `keybindings.json` in the Pi agent directory, then run `/reload`:

```json
{ "tui.select.up": ["up", "k"], "tui.select.down": ["down", "j"] }
```

This also changes Pi's other lists. The keys you set replace the default ones, so list those you want to keep: with
`"tui.select.cancel": "q"`, neither Escape nor Ctrl+C goes back. TaskCrew's own keys (Left, Right, Tab, F, H, P and L)
are fixed. If you set one of them for a `tui.select.*` action, that action wins, and the key hints no longer name the key
for TaskCrew's action. The hints show the keys you set. In a narrow or short terminal they name only the most important
actions, with one key or pair for each, but all keys work.

A line such as `Task 2 of 120 · #7` has the task's position among the tasks in the view, from the newest one, and its
number. The position can change. The number does not, and later tasks continue the numbering, also in a resumed session.
The area above the editor adds it to tasks that have no title or would otherwise look alike.

TaskCrew keeps up to 100 tasks in memory, plus any others that are still queued or running, and drops the oldest finished
ones first. A dropped task stays in `/taskcrew` only if its history was saved, which is off by default. The session part of
the list has all tasks with saved history on the current branch of the conversation, however many there are, also after a
resume. Once the history of a task expires, its detailed activity is removed. The task then shows "History expired", and
keeps its instructions and final result.

The view shows only the user-visible output, never private reasoning, and tasks keep running while it is open. It
cannot steer, message, cancel or take over a task. It has no keyboard shortcut of its own. Without an interactive
terminal the tool works and `/taskcrew` does nothing.

## Troubleshooting

- **`Unknown agent`**: the file is not in `~/.pi/agent/agents/` or `.pi/agents/`, has no `.md` extension, or was
  skipped. The error gives the reason for each file under `Skipped files`.
- **`requires user approval`**: a project agent needs explicit trust or your approval; see Trust and permissions.
- **`unsupported tool`**: `tools` names something other than the built-in tools listed above.
- **`taskcrew/settings.json` errors**: see [Configure limits](#configure-limits) for the values it accepts.
- **A size-limit error**: ask the agent for a shorter reply, or split the batch.
- **A task `failed` with a cleanup warning**: if it says that commands may still be running, stop them yourself.
- **`leftover compiler folder(s)` at startup**: harmless, so you can leave them. Do not delete all of
  `%LOCALAPPDATA%\pi-subagents-compiler`: links and anything you do not recognize in it can be somebody else's. To clean
  up, close every Pi, including delegated ones that still run. Then delete only a real folder, not a link, whose name is
  a UUID and that has a regular file `lease` in it with that name as its first line. A folder without that record, which
  an interrupted start or cleanup can leave, is kept and can be counted at every start of Pi. If another Pi is just
  setting up or cleaning up a run, the message can also appear once without anything being left over.

## Manual smoke tests

Routine tests need no credentials. These checks use a real model, so run them by hand with your own agents, on Linux at
minimum:

1. A scout agent returns a reply for one task.
2. A batch of two scouts runs in parallel; `/taskcrew` shows both, switches between them, and Escape returns without
   stopping them.
3. A review agent whose reply is a JSON verdict returns that JSON unchanged.
4. Cancelling a running batch stops the children and any command they started.
5. A task-level `model` and `thinkingLevel` take effect, in a single task and in a batch.
6. A project agent is refused without trust and runs once trusted or approved.

Hosted CI runs automated tests on Ubuntu and Windows. Verify macOS changes locally.

## Investigate Windows cancellation cleanup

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

## Develop

From the repository root:

```sh
npm --prefix taskcrew ci
npm --prefix taskcrew run typecheck
npm --prefix taskcrew run format:check
npm --prefix taskcrew test
```

Tests use a stand-in Pi process and need no credentials or model calls. Third-party notices are in
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
