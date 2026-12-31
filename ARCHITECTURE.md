# Architecture

This repository is a collection of independent Pi extensions. This map covers the collection; each extension documents
its own internals next to its code.

## Layout

```mermaid
flowchart TD
  root["pi-extensions/"] --> docs["README.md, AGENTS.md, GLOSSARY.md, ARCHITECTURE.md"]
  root --> taskcrew["taskcrew/"]
  taskcrew --> pkg["package.json, lockfile, tsconfig.json"]
  taskcrew --> subdocs["README.md, ARCHITECTURE.md"]
  taskcrew --> src["src/ and index.ts"]
  taskcrew --> tests["tests/"]
  taskcrew --> assets["assets/: recorded terminal examples"]
```

## Boundaries

- The repository layout convention is in [AGENTS.md](AGENTS.md). Extensions do not import from each other and share no
  build step.
- Pi loads an extension's `index.ts` directly. There is nothing to compile.
- The root files describe the collection only. Extension behavior, configuration and internals belong in that
  extension's README.

## Checks

Each extension defines its own scripts. For `taskcrew/`, run from the repository root:

- `npm --prefix taskcrew ci` installs from the lockfile.
- `npm --prefix taskcrew run typecheck`, `run format:check` and `test` verify it.

## Adding an extension

1. Create the extension following [AGENTS.md](AGENTS.md), with its own `package.json`, lockfile and `README.md`.
2. Add a row to the table in the root [README.md](README.md).
3. Extend the layout above only if the collection structure changes.

## Status

| Area                                                                                     | State                                                      |
| ---------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| `taskcrew/` configuration, discovery, trust, execution, scheduling, tool and terminal UI | Implemented                                                |
| Per-extension architecture map ([taskcrew/ARCHITECTURE.md](taskcrew/ARCHITECTURE.md))    | Available                                                  |
| Continuous integration                                                                   | Ubuntu and Windows tests, Ubuntu formatting check          |
