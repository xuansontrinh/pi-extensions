# Architecture

This repository is a collection of independent Pi extensions. This map covers the collection; each extension documents
its own internals next to its code.

## Layout

```mermaid
flowchart TD
  root["pi-extensions/"] --> docs["README.md, AGENTS.md, GLOSSARY.md, ARCHITECTURE.md"]
  root --> subagents["subagents/ (in development)"]
  subagents --> pkg["package.json, lockfile, tsconfig.json"]
  subagents --> src["src/ and index.ts"]
  subagents --> tests["tests/"]
```

## Boundaries

- The repository layout convention is in [AGENTS.md](AGENTS.md). Extensions do not import from each other and share no
  build step.
- Pi loads an extension's `index.ts` directly. There is nothing to compile.
- The root files describe the collection only. Extension behavior, configuration and internals belong in that
  extension's README.

## Checks

Each extension defines its own scripts. For `subagents/`, run from the repository root:

- `npm --prefix subagents ci` installs from the lockfile.
- `npm --prefix subagents run typecheck`, `run format:check` and `test` verify it.

## Adding an extension

1. Create the extension following [AGENTS.md](AGENTS.md), with its own `package.json`, lockfile and `README.md`.
2. Add a row to the table in the root [README.md](README.md).
3. Extend the layout above only if the collection structure changes.

## Status

| Area | State |
| --- | --- |
| `subagents/` configuration, agent discovery, trust and task resolution | In development |
| `subagents/` process execution, scheduling, tool and terminal UI | Planned |
| Per-extension architecture map (`subagents/ARCHITECTURE.md`) | Planned |
| Continuous integration | Planned |
