# Working in pi-extensions

- Keep each extension in its own top-level directory, alongside its documentation and tests.
- Keep the root README and glossary about the collection. Update the README when adding an extension or changing its availability.
- Check the extension API against the installed Pi documentation and examples before changing an integration.
- When composing Pi extensions that modify the system prompt, check hook ordering. An extension returning `systemPrompt` can override later changes to `systemPromptOptions`. Verify that the final model request contains all intended instructions.
- Build general-purpose Pi extensions that work with Pi and the host system’s conventions. Protect the data each extension manages, but leave user-managed configuration to the user. Don’t add workarounds for every possible misconfiguration.
- Distinguish failures reproduced with synthetic inputs from those observed in normal use. For Pi or provider defects, prefer a targeted warning, documentation and an upstream report over changing unrelated tools. Require evidence of real-world impact and explicit approval before adding a broader workaround.
- Before adding or locking tests, check nearby suites and shared test helpers for equivalent setup and assertions. Reuse them where possible, and flag duplication in locked files rather than editing them.
- When changing a Pi interface, compare real terminal screenshots with the agreed design at narrow and wide sizes. Refresh affected README screenshots and animations using non-sensitive examples from the running extension.
- When testing asynchronous Pi interfaces, wait for the expected state or an explicit event with a bounded timeout. Avoid fixed delays that can pass locally but fail on slower systems.
- When testing Pi display recovery, keep the original chat rows on screen through the next turn. Rebuilding the rows first can hide duplicate or stale replies caused by cached components.
- When testing process cleanup, verify both that the runner returns within its deadline and that the parent process can exit naturally. A surviving child or retained listener can keep resources alive after the runner returns.
- When testing child processes, register cleanup immediately after spawning and await exit before removing temporary directories. Do not rely solely on PID files written by the child: startup can fail before they are created. Use test-owned process handles or independent ownership records, and verify that unrelated processes remain unaffected.
- When testing environment variables on Windows, avoid stubbing multiple spellings of the same key unless they are distinct. Windows treats names case-insensitively, but Vitest restores each spelling separately. Check that subsequent tests still receive the original environment.
- Keep local Loopwright task files out of commits.
- Track all deferred work in GitHub Issues, not in local task files or personal backlogs. Link an existing issue if one covers the work. Otherwise, create an issue that explains the problem, its impact and the expected outcome, and apply the relevant labels.
- Include reproducible steps in every issue: give prerequisites, exact commands or actions, expected and actual results, and how often the problem occurs. Distinguish observed failures from simulations.
- In GitHub issue and pull request descriptions, reference issues as `#123` in the same repository or `owner/repo#123` across repositories. Leave references outside code spans so GitHub links them automatically.
- When filing a GitHub issue about an extension, apply its existing label. If none exists, create and apply `extension:<name>` using the extension’s directory name (for example, `extension:taskcrew`).
