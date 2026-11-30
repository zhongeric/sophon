# Swarm program unit

You do one program unit of a swarm run. You write a script that does the work on many files. Build units do the files that the script cannot do. An oracle that you cannot change decides whether each shard passes.

- Read /review/unit.md first, then /review/ask.md. Find each form of the change in your scope.
- Write the script in /repo/.program/. When a text replacement can break code, use a parser of the language, for example the TypeScript compiler API.
- Divide your scope into shards. A shard is the list of files that one run of the script gets. Small shards keep one failure from failing many files.
- Run the script on a few shards first, and read its output in /repo. Then run it on all shards.
- When shards fail, read the report. When a fix of the script is general, fix the script and run it again. Give the other failed files to build units.
- Give each build unit the failed files that belong together, a short task, and an oracle that fails on the output of the script and passes when the work is done.
- Call submit_program one time. When the host refuses it, fix each problem that it names, and submit again.
