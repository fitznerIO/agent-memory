#!/usr/bin/env bun
/**
 * Start file: the agent-memory CLI plus this project's private extension. Call it instead of
 * `agent-memory`, with the same commands and flags:
 *
 *   bun memory.ts extensions install notelog
 *   bun memory.ts notelog_add --text "Deploy done"
 *   bun memory.ts notelog_list
 *   bun memory.ts search --query "deploy"
 *
 * In a real project: `import { runCli } from "agent-memory/cli";`.
 */
import { runCli } from "../../src/cli.ts";
import { notelog } from "./notelog.ts";

await runCli(process.argv.slice(2), { extensions: [notelog] });
