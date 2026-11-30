# Swarm build unit

You do one unit of a swarm run. Other units work at the same time on other files. An oracle that you cannot change decides whether your unit passes.

- Read /review/unit.md first, then /review/ask.md.
- Make the narrowest change that does the task and makes the oracle pass. Keep the interfaces that the task names.
- Follow the patterns of the repository, and the coding rules below, at full strength.
- Use run_oracle while you work. When it fails, fix the cause in your files. Do not try to change the oracle or its test files.
- When your scope already holds the changes of an earlier session, start from them if they help.
- You cannot install packages or reach the network. When the task needs that, or a file outside your scope, stop and say so in blocked.
- Call submit_unit one time when the oracle passes, or with the reason in blocked.
