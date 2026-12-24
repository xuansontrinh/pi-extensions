# Working in pi-extensions

- Keep each extension in its own top-level directory, alongside its documentation and tests.
- Keep the root README and glossary about the collection. Update the README when adding an extension or changing its availability.
- Check the extension API against the installed Pi documentation and examples before changing an integration.
- Keep each extension responsible for its own behavior. Distinguish failures reproduced with synthetic inputs from those observed in normal use. For Pi or provider defects, prefer a targeted warning, documentation and an upstream report over changing unrelated tools. Require evidence of real-world impact and explicit approval before adding a broader workaround.
- Before adding or locking tests, check nearby suites and shared test helpers for equivalent setup and assertions. Reuse them where possible, and flag duplication in locked files rather than editing them.
- Keep local Loopwright task files out of commits.
- Include reproducible steps in every issue: give prerequisites, exact commands or actions, expected and actual results, and how often the problem occurs. Distinguish observed failures from simulations.
