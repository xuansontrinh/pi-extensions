# TaskCrew runtime benchmarks

From the repository root, install the pinned development dependencies with `npm --prefix taskcrew ci` and run
`npm --prefix taskcrew run benchmark`. The benchmark is opt-in. It uses disposable Pi profiles, projects and homes,
synthetic agents and scripted replies; no credentials or live model calls are needed. Pi can still inherit project
context files from ancestor directories, so use a system temp location with no `AGENTS.md` or `CLAUDE.md` above it.
The host must allow child processes and a loopback TCP listener. The JSON report gives elapsed milliseconds,
individual samples, counts, medians and ranges, and records the OS, architecture, Node.js and Pi versions. A missing
event or failed scenario is reported without partial timings and makes the command exit nonzero after the remaining
scenarios run.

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
