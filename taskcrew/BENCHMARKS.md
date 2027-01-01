# TaskCrew runtime benchmarks

From the repository root, install the pinned development dependencies with `npm --prefix taskcrew ci` and run
`npm --prefix taskcrew run benchmark`. The benchmark is opt-in. It uses disposable Pi profiles, projects and homes,
synthetic agents and scripted replies; no credentials or live model calls are needed. Pi still searches for context
files from the project directory up to the filesystem root. Before running, check the resolved system temp directory
itself and every ancestor, including the root, for `AGENTS.override.md`, `AGENTS.md`, `AGENTS.MD`, `CLAUDE.md` and
`CLAUDE.MD`. Use a temp location with none of these files (set `TMPDIR` on Unix or `TEMP` and `TMP` on Windows if
needed). An empty subdirectory does not help if an ancestor contains one of the files.

The host must allow child processes and a loopback TCP listener. The JSON report gives elapsed milliseconds,
individual samples, counts, medians and ranges, and records the OS, architecture, Node.js and Pi versions. Only numeric
release versions are reported; other version strings appear as `unknown`. A missing event or failed scenario is reported
without partial timings and makes the command exit nonzero after the remaining scenarios run. Routine tests use scripted
clocks and do not run the benchmark workloads or enforce timing thresholds.

For a comparison, extract the JSON object from the command output and compare the same scenarios and metrics in the
[local baseline](benchmarks/baseline.json). Use the same Node.js and Pi versions, filesystem and hardware where possible;
run with a similarly idle host, especially for concurrent children. On Unix, keep the same shell `umask` for each run:
it shapes the synthetic settings file's permissions. On Linux, if the file is group-writable and its owner and group IDs
match, verification also runs `ls -ld` to check for an ACL. A mask such as `0022` removes group write and skips that
check, unlike `0002` on a system where the file's group ID matches the user ID. Match those conditions locally without
adding them to the report. Repeat the full command and compare medians, ranges, and individual samples rather than
treating one run or the minimum as a regression threshold. Match sample positions when comparing first versus subsequent
requests or the third task's queue wait. The baseline measures only one Linux x64 host using Node.js v26.13.0 and Pi
1.11.0. Other platforms, including macOS and Windows, are unmeasured.

## Measurement boundaries

### Startup and first use

Each sample creates a new in-memory Pi SDK parent, loads the TaskCrew extension and binds Pi's RPC-mode extensions
through `session_start`. `parentStartup` ends after binding and excludes fixture and loopback-server setup, Node process
startup, imports already loaded by the benchmark worker, terminal initialization, and parent disposal. It includes
Pi's session services and resource loading plus TaskCrew's initialization and startup hooks; it does not isolate a
TaskCrew-only initialization time or measure a full CLI parent launch.

`firstDelegation` and `subsequentDelegation` each measure one foreground parent prompt with a scripted `subagent` tool
call and follow-up reply. Both launch a fresh Pi CLI child without saved history; only the second reuses the already
initialized parent and its TaskCrew session. The first call can include lazy TaskCrew configuration, but both do agent discovery, trust and
request resolution, scheduling and child execution. TaskCrew's existing dispatch event marks successful spawn (the
launcher on Windows), **not** Pi readiness. The loopback server marks receipt of the first child's HTTP request.
`spawnToRequest` covers bootstrap after spawn, Pi initialization and resource loading, and prompt/request preparation.
`requestToCompletion` includes the scripted reply, Pi's handling of it, child shutdown and TaskCrew's result handling,
plus the remainder of the scripted parent turn. Request and completion intervals are listed first, then subsequent,
for each sample. OS caches are not cleared; even a new parent session is not a cold machine or Node process.

The three variants are blank instructions and no extra extension, nonblank instructions and no extra extension, and
blank instructions with one local extension. The instruction variant also switches the child from JSON to RPC and
loads the bundled receiver, so it combines a mode change, receiver loading, instruction transport and prompt assembly.
The local extension variant combines TaskCrew/Pi source resolution before spawn with actual loading and the extension's
prompt hook after spawn. The benchmark checks the actual child request for the expected markers and checks the reply
on the same run. Neither difference isolates a single operation; there is no separate diagnostic launch or cache reset.

### Preparation

For each of 1, 10 and 50 project agent definitions, discovery times TaskCrew's scan, file checks, reads and parsing of
the project and profile agent directories. Repeated discovery runs the same code against the same files later in each
sample. Configuration loads and validates the disposable TaskCrew settings file. Trust lookup uses Pi's store to read
an explicit saved project decision, without UI. Permission verification separately runs TaskCrew's settings-file
ownership and access checks; configuration loading already includes those checks, so the two times are not additive.
Fixture writes, including the trust decision, are outside the timed operations.

### Delegation and concurrency

Foreground and background use the same synthetic tool input and real Pi CLI children with replies from the same
loopback model script. The benchmark calls the TaskCrew tool directly with the selected execution setting. It excludes
parent turns, terminal rendering, child history and background notification delivery. Each batch starts at submission
and ends when the TaskCrew final result resolves. In background, the acknowledgement is also measured at receipt;
it is not a completion signal.

The scheduler adapter observes queue entry, slot acquisition and the resolution of the work occupying the slot,
including child cleanup. The report lists queue wait (entry to acquisition), execution (acquisition to work resolution)
and task completion (submission to work resolution) in submission order, even when tasks finish out of order. Both
modes use two slots with one, two or three tasks. Batch completion is one wall-clock interval, not a sum of overlapping
task durations.

### Activity, history and inspector

- **Activity**: Each processing sample decodes 80 synthetic JSON event records (40 tool starts and ends), applies them
  to TaskCrew's execution state and builds progress snapshots. The rendering sample lays out 80 full-board frames
  of one live task using precomputed snapshots and a 100-column board. Neither sample includes running the task,
  streaming from a child, draw scheduling or terminal writes.
- **History**: Each sample writes, then reads, then expires either 2 or 32 private sessions, each with 16 tool calls
  and a reply. Writing includes private storage checks, Pi's native session appends and TaskCrew's completion record.
  Reading includes opening, decoding and checking each saved session. Cleanup checks and removes expired sessions
  and leaves expiry markers. Aging the records and resetting the directory are untimed. This varies session count,
  not individual transcript length, and does not measure storage on a cold filesystem cache or live-child writes.
- **Inspector**: Opening creates the component, adds three synthetic tasks and draws the list. Navigation sends Down
  and Enter and draws both frames. For refresh, the selected task's history is initially loaded outside the timer.
  The sample increments the live call count, waits for the inspector's history-read callback, and draws the updated
  view. Drawing writes to a 100×30 in-memory terminal. This excludes the `/taskcrew` command's session restoration
  and Pi's render scheduler, and does not measure physical terminal repaint.

## Local baseline results

These are medians in milliseconds from five repetitions per scenario. The JSON includes every sample and its range.
Startup request intervals pool both first and subsequent delegations (ten samples).

| Startup variant     | Parent startup | First delegation | Subsequent delegation | Spawn to request | Request to completion |
| ------------------- | -------------: | ---------------: | --------------------: | ---------------: | --------------------: |
| Plain               |           25.8 |            225.9 |                 225.7 |            195.3 |                  20.3 |
| Custom instructions |           20.9 |            263.9 |                 261.0 |            230.4 |                  20.1 |
| One local extension |           21.9 |            258.8 |                 250.6 |            219.1 |                  24.1 |

Reusing the parent did not remove the child launch cost: the plain variant's first and subsequent spawn-to-request
medians were 189.6 and 197.9 ms. The instruction variant's pooled median was 35.1 ms higher than plain, combining RPC
and receiver loading with instruction handling. The local extension variant's median was 23.8 ms higher; its range
(214.3–230.9 ms) did not overlap the plain range (185.9–206.2 ms) in this run. Neither difference isolates the cost of
the added feature. The parent-startup rows do not measure loading either child variant in the parent and should not
be read as evidence of a parent speedup.

| Preparation    | Discovery | Repeated discovery | Configuration | Permission verification | Saved trust lookup |
| -------------- | --------: | -----------------: | ------------: | ----------------------: | -----------------: |
| 1 definition   |      0.38 |               0.64 |          6.50 |                    5.84 |               0.25 |
| 10 definitions |      3.81 |               3.53 |          6.45 |                    5.86 |               0.23 |
| 50 definitions |     16.80 |              12.67 |          7.41 |                    6.47 |               0.25 |

Repeated discovery still took over 12 ms for 50 definitions, even though its median was lower than the first scan's.
Configuration medians were 6.45–7.41 ms, close to the separate permission-verification medians. These intervals are
not additive.

| Delegation mode | 1 task completion | 2 task batch completion | 3 task batch completion | Third task queue wait |
| --------------- | ----------------: | ----------------------: | ----------------------: | --------------------: |
| Foreground      |             238.1 |                   257.1 |                   490.2 |                 235.5 |
| Background      |             248.0 |                   257.7 |                   496.7 |                 234.5 |

Two tasks ran in one wave; three required a second wave. The third-task values take every third queue sample in
submission order: the pooled queue median describes a task with a slot, not the queued task. Background acknowledgement
took 6.8, 11.8 and 10.9 ms for one, two and three tasks respectively. It returned early, while the batch completion
medians remained close to those of the foreground runs.

| Responsiveness workload | Operation medians (ms)                    |
| ----------------------- | ----------------------------------------- |
| Activity                | Process: 0.67; render: 1.32               |
| Small history           | Read: 1.14; write: 3.32; cleanup: 4.68    |
| Large history           | Read: 25.52; write: 58.76; cleanup: 43.09 |
| Inspector               | Open: 0.27; navigate: 0.75; refresh: 1.24 |

History read, write and cleanup grew to tens of milliseconds with more sessions. Activity and inspector medians were
much smaller on these fixtures; the results do not rule out expensive large live boards or long saved transcripts.

## Child startup profile

Run `npm --prefix taskcrew run profile:startup` from the repository root with the same dependencies, disposable temp
location and loopback access as the benchmark. Each run takes five samples of each startup variant. It calls TaskCrew's
runner directly, not the SDK parent tool, and gives each fresh Pi CLI child a new project, profile and home. It verifies
that exactly one model request contains the expected prompt markers and that TaskCrew returns the scripted reply. The
opt-in command reports one result per attempt and exits nonzero if any timing, outcome or cleanup is invalid. The report
contains no raw diagnostics, prompts, replies or file paths. Neither normal use nor the benchmark enables profiling.

`spawnToRequest` is the wall-clock interval from TaskCrew's successful spawn event (for the launcher on Windows) to
receipt of the first loopback HTTP request. This uses the parent's monotonic clock. `piMain` is the `TOTAL` of Pi's
`PI_TIMING=1` main group, which uses whole milliseconds. `createAgentSessionRuntime` is a checkpoint interval within
that total, covering session runtime creation, including resource loading. The extension module-import and factory
checkpoints overlap main timing; they are intervals between Pi's extension checkpoints, not exclusive costs. They
are not added to the total or subtracted again. `unattributed` is only the difference between `spawnToRequest` and
`piMain`. The diagnostics do not divide that remainder among process bootstrap, earlier Pi work, RPC handoff, prompt
assembly, request transport or instrumentation overhead. They also do not time the parent-side resolution of local
extension sources before spawn. Use the uninstrumented benchmark, not this profile, to evaluate speedups.

### Measurements and candidate

The follow-up used Linux x64 (kernel 7.0.0, AMD Ryzen 9 9950X3D, 16 logical CPUs visible), Node.js v26.13.0 and Pi
1.11.0, with a tmpfs temp directory and `umask 0002`. OS caches were not cleared. There was no fixed CPU affinity and
host load varied. Windows and macOS were not measured. The table gives medians and ranges in milliseconds from three
profile runs on unchanged runtime code (15 valid samples per variant).

| Startup variant     | Spawn to request    | Pi main    | `createAgentSessionRuntime` | Extension module import | Unattributed        |
| ------------------- | ------------------- | ---------- | --------------------------- | ----------------------- | ------------------- |
| Plain               | 210.7 (200.4–249.2) | 40 (36–51) | 33 (29–44)                  | —                       | 170.7 (162.8–198.2) |
| Custom instructions | 234.4 (223.1–257.4) | 63 (54–72) | 57 (48–64)                  | 21 (19–25)              | 173.0 (161.6–187.9) |
| One local extension | 227.5 (213.1–242.4) | 52 (47–59) | 44 (41–51)                  | 9 (7–11)                | 176.5 (163.1–192.4) |

Runtime creation was the largest observed Pi main interval, but most elapsed time was unattributed in every variant.
The instruction receiver's module import was the clearest TaskCrew-owned lead. The receiver imported the parent-side
process-ownership module only to read the run marker's environment variable name. The candidate moved that constant
into a dependency-free module shared by the same consumers; it did not change the child CLI, pipe handshake, ownership
checks, cancellation or reply handling. Three candidate profile runs had a 15 ms median for the receiver's module-import
checkpoint; that alone does not establish a user-facing gain.

To compare, run `npm --prefix taskcrew run benchmark` without `PI_TIMING` on both revisions. The table gives the
median `spawnToRequest` for each full run, pooling first and subsequent delegations (ten samples per variant per run).
After three runs on each revision, two further pairs alternated the unchanged runtime (A) and the candidate (B).
The [original baseline](benchmarks/baseline.json) was not updated.

| Runs                  | Plain                    | Custom instructions      | One local extension      |
| --------------------- | ------------------------ | ------------------------ | ------------------------ |
| Unchanged runtime     | 210.7, 208.7, 352.8      | 233.5, 235.1, 364.5      | 221.1, 230.8, 345.0      |
| Candidate             | 285.1, 191.7, 228.7      | 312.5, 219.6, 215.7      | 297.8, 223.7, 203.9      |
| Alternating A/B pairs | 219.2/188.8, 189.4/186.4 | 236.1/206.3, 210.7/213.0 | 219.5/201.8, 200.1/204.1 |

In the first alternating pair, the instruction variant improved by 29.8 ms, but the plain control improved by 30.4 ms.
In the second pair, the instruction variant was 2.3 ms slower even though plain was 3.0 ms faster. The first-delegation
medians for instructions were 284.0/241.9 ms and 245.9/244.3 ms for the two pairs; subsequent medians were
268.6/228.1 ms and 235.5/244.8 ms. The candidate did not show a repeatable gain beyond variation in the uninstrumented
benchmark, so it was reverted. No runtime speedup is claimed.

## Optimization priorities

1. **Use the startup profile before changing child launch.** The [profile medians above](#measurements-and-candidate)
   show that most of the spawn-to-request interval is unattributed, not one operation. Verify changes in the
   uninstrumented benchmark without weakening isolation or changing concurrency limits.
2. **Profile large history writes and expiry next.** At 32 sessions, the median history write took 58.76 ms; cleanup
   took 43.09 ms. At two sessions, the medians were 3.32 ms and 4.68 ms. Separate native session appends, directory
   checks and expiry work before considering changes. Preserve ownership verification, the second evidence check before
   deletion and expiry markers.
3. **Target repeated discovery only after measuring the larger costs.** With 50 definitions, repeated discovery still
   took 12.67 ms versus 16.80 ms for the initial scan. Investigate reuse of unchanged discovery data with explicit
   invalidation for definition, project and trust changes. Do not cache away permission checks or saved trust decisions.
4. **Defer activity and inspector tuning on this evidence.** The rendering median was 1.32 ms for 80 activity frames;
   the inspector refresh median was 1.24 ms. Measure larger views and physical terminal behavior before allocating
   optimization work here.
