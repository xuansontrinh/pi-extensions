# TaskCrew runtime benchmarks

From the repository root, install the pinned development dependencies with `npm --prefix taskcrew ci` and run
`npm --prefix taskcrew run benchmark`. The benchmark is opt-in. It uses disposable Pi profiles, projects and homes,
synthetic agents and scripted replies; no credentials or live model calls are needed. Pi can still inherit project
context files from ancestor directories, so use a system temp location with no `AGENTS.md` or `CLAUDE.md` above it.
The host must allow child processes and a loopback TCP listener. The JSON report gives elapsed milliseconds,
individual samples, counts, medians and ranges, and records the OS, architecture, Node.js and Pi versions. A missing
event or failed scenario is reported without partial timings and makes the command exit nonzero after the remaining
scenarios run. Routine tests use scripted clocks and do not run the benchmark workloads or enforce timing thresholds.

For a comparison, extract the JSON object from the command output and compare the same scenarios and metrics in the
[local baseline](benchmarks/baseline.json). Use the same Node.js and Pi versions, filesystem and hardware where possible;
run with a similarly idle host, especially for concurrent children. Repeat the full command and compare medians,
ranges, and individual samples rather than treating one run or the minimum as a regression threshold. Match sample
positions when comparing first versus subsequent requests or the third task's queue wait. The baseline measures only
one Linux x64 host using Node.js v26.13.0 and Pi 1.11.0. Other platforms, including macOS and Windows, are unmeasured.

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
| Plain               |           23.8 |            221.1 |                 213.5 |            187.9 |                  20.6 |
| Custom instructions |           18.5 |            237.9 |                 233.5 |            208.6 |                  18.4 |
| One local extension |           17.9 |            225.8 |                 215.7 |            193.5 |                  19.4 |

Reusing the parent did not remove the child launch cost: the plain variant's first and subsequent spawn-to-request
medians were 188.0 and 186.0 ms. Instructions added 20.7 ms to the pooled median in this run; that difference combines
RPC and receiver loading with instruction handling. The local extension variant differed by 5.6 ms, but its range
(187.7–201.1 ms) overlapped the plain range (183.6–199.0 ms). The parent-startup rows do not measure loading either
child variant in the parent and should not be read as evidence of a parent speedup.

| Preparation    | Discovery | Repeated discovery | Configuration | Permission verification | Saved trust lookup |
| -------------- | --------: | -----------------: | ------------: | ----------------------: | -----------------: |
| 1 definition   |      0.41 |               0.46 |          5.27 |                    4.77 |               0.19 |
| 10 definitions |      2.84 |               2.77 |          4.97 |                    4.56 |               0.17 |
| 50 definitions |     11.71 |              11.79 |          5.24 |                    4.57 |               0.20 |

Repeated discovery was not noticeably cheaper for 50 definitions. Configuration stayed near 5 ms across sizes, and the
separate permission-verification timings account for much of that scale; these intervals are not additive.

| Delegation mode | 1 task completion | 2 task batch completion | 3 task batch completion | Third task queue wait |
| --------------- | ----------------: | ----------------------: | ----------------------: | --------------------: |
| Foreground      |             210.2 |                   220.0 |                   424.1 |                 205.0 |
| Background      |             206.7 |                   215.4 |                   422.3 |                 207.4 |

Two tasks ran in one wave; three required a second wave. The third-task values take every third queue sample in
submission order: the pooled queue median describes a task with a slot, not the queued task. Background acknowledgement
took 5.1, 9.1 and 9.2 ms for one, two and three tasks respectively. It returned early, without a comparable change in
batch completion here.

| Responsiveness workload | Operation medians (ms)                    |
| ----------------------- | ----------------------------------------- |
| Activity                | Process: 0.81; render: 1.64               |
| Small history           | Read: 0.95; write: 2.63; cleanup: 3.06    |
| Large history           | Read: 16.11; write: 42.27; cleanup: 34.25 |
| Inspector               | Open: 0.20; navigate: 0.81; refresh: 0.90 |

History write and cleanup grew to tens of milliseconds with more sessions. Activity and inspector medians were much
smaller on these fixtures; the results do not rule out expensive large live boards or long saved transcripts.

## Optimization priorities

1. **Break down child startup before changing it.** Plain spawn-to-request had a 187.9 ms median out of about 221 ms
   for first delegation. Profile Pi initialization and resource loading within that combined interval, then check whether
   the instruction receiver or extension loading adds avoidable work. The third task waited another 205–207 ms for the
   first wave at two slots, so reducing time per child would also reduce queue wait without weakening isolation or
   changing concurrency limits.
2. **Profile large history writes and expiry next.** At 32 sessions, the median history write took 42.27 ms; cleanup
   took 34.25 ms. At two sessions, the medians were 2.63 ms and 3.06 ms. Separate native session appends, directory
   checks and expiry work before considering changes. Preserve ownership verification, the second evidence check before
   deletion and expiry markers.
3. **Target repeated discovery only after measuring the larger costs.** With 50 definitions, repeated discovery still
   took 11.79 ms versus 11.71 ms for the initial scan. Investigate reuse of unchanged discovery data with explicit
   invalidation for definition, project and trust changes. Do not cache away permission checks or saved trust decisions.
4. **Defer activity and inspector tuning on this evidence.** The combined rendering median was 1.64 ms for 80 activity
   frames; the inspector refresh median was 0.90 ms. Measure larger views and physical terminal behavior before
   allocating optimization work here.
