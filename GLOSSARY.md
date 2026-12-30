# Glossary

- **Extension**: A module that adds tools, commands, or other behavior to Pi.
- **Parent session**: The Pi conversation that delegates a task and receives the result.
- **Subagent**: An agent that takes on a task and reports back to the parent session. TaskCrew calls each subagent a **crew member**.
- **Agent profile**: A reusable definition of an agent's role, instructions and tools.
- **Child session**: The Pi session in which a subagent works on its task.
- **Fresh conversation**: A conversation that starts without the parent session's chat history. It can still share project files with the parent.
- **Task**: One numbered unit of work in TaskCrew: a crew member's assignment or one managed command.
- **Managed command**: A non-interactive local command started and tracked by `taskcrew_command`. Pi's native Bash is separate.
- **Batch**: Multiple crew member tasks submitted in one `subagent` call. They move to the background together but can be inspected or cancelled individually.
- **Foreground task**: A task whose caller waits for the final result unless the call moves to the background.
- **Background task**: A task that can continue after its caller receives a numbered acknowledgement, while the user keeps chatting.
- **Crew board**: The live summary of crew member and managed command tasks above the Pi editor.
- **Task list**: The `/taskcrew` view for browsing and selecting tasks.
- **Task inspector**: The view of one task's crew activity and reply, or one managed command's timing and output.
- **Activity**: The tool calls a crew member makes while working on a task.
