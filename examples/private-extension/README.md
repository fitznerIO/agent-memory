# Example: a private extension outside the package

`notelog.ts` is an extension that is not part of agent-memory. `memory.ts` is the start file that runs the
normal CLI with it (`runCli` from `agent-memory/cli`). Nothing in the core changes, and nothing is loaded from a
folder or by a dynamic import: the start file names the extension in code.

```bash
bun memory.ts extensions install notelog
bun memory.ts notelog_add --text "Deploy done"
bun memory.ts notelog_list
bun memory.ts extensions uninstall notelog
```

All other commands (`store`, `search`, `import`, …) work through `memory.ts` as well.
