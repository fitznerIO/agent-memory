#!/usr/bin/env bun
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { buildExtensionDispatch } from "./extensions/tool-registry.ts";
import { createMemorySystem } from "./index.ts";
import type { MemorySystem } from "./index.ts";
import { migrateDiscoverConnections } from "./migration/discover-connections.ts";
import { migrateNamespaceTags } from "./migration/namespace-tags.ts";
import { migrateSplitFiles } from "./migration/split-files.ts";
import { findEnclosingStore, findProjectRoot } from "./shared/config.ts";

/** Flags given without a value; parseArgs stores them as "true". */
const valuelessFlags = new Set<string>();

function parseArgs(argv: string[]): {
  command: string;
  positionals: string[];
  flags: Record<string, string>;
} {
  const [command, ...rest] = argv;
  const flags: Record<string, string> = {};
  const positionals: string[] = [];

  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i] as string;
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const value = rest[i + 1];
      if (value !== undefined && !value.startsWith("--")) {
        flags[key] = value;
        valuelessFlags.delete(key); // a later `--key value` wins over an earlier bare `--key`
        i++;
      } else {
        // Boolean flag (e.g. --confirm, --global, --no-global)
        flags[key] = "true";
        valuelessFlags.add(key);
      }
    } else {
      // Bare positional (e.g. `extensions install billing`).
      positionals.push(arg);
    }
  }

  return { command: command ?? "", positionals, flags };
}

/**
 * A numeric flag, or undefined if absent. Rejects what is not a number in range with a readable
 * message: `--limit -1` or `--limit abc` used to reach SQLite and fail there with
 * "k value in knn queries must be >= 0" or "datatype mismatch" (#9).
 */
function numberFlag(
  flags: Record<string, string>,
  name: string,
  kind: "positive-int" | "score",
  max?: number,
): number | undefined {
  const raw = flags[name];
  if (raw === undefined) return undefined;
  // Number("") and Number(" ") are 0; a blank value is not a number here.
  const value = raw.trim() === "" ? Number.NaN : Number(raw);
  const ok =
    kind === "positive-int"
      ? Number.isInteger(value) &&
        value > 0 &&
        (max === undefined || value <= max)
      : Number.isFinite(value) && value >= 0 && value <= 1;
  if (!ok) {
    const expected =
      kind === "score"
        ? "a number from 0 to 1"
        : max === undefined
          ? "a whole number above 0"
          : `a whole number from 1 to ${max}`;
    console.error(`Invalid --${name}: ${raw} (expected ${expected})`);
    process.exit(1);
  }
  return value;
}

/**
 * sqlite-vec returns at most 4096 nearest neighbours. search() fetches limit × 5 candidates when a
 * tag or connection filter is set, and searchHybrid pools 3 × that, so limit × 15 must stay below
 * 4096 (273 at most). 200 leaves room and is a round number to remember.
 */
const MAX_SEARCH_LIMIT = 200;

function requireFlag(flags: Record<string, string>, name: string): string {
  const value = flags[name];
  if (!value) {
    console.error(`Missing required flag: --${name}`);
    process.exit(1);
  }
  // `forget --query --confirm` (an empty shell variable) used to search for the word "true".
  if (valuelessFlags.has(name)) {
    console.error(`Missing value for --${name}`);
    process.exit(1);
  }
  return value;
}

/**
 * Print a command's result: pretty JSON by default, one line with --quiet. An agent reading a long
 * JSON answer (plus a warning on stderr) took a successful `store` for a failure. A result that
 * reports `success: false` is always printed in full, so --quiet never hides a failure.
 */
function report(
  flags: Record<string, string>,
  result: unknown,
  quietLine: string,
): void {
  const failed =
    typeof result === "object" &&
    result !== null &&
    "success" in result &&
    result.success === false;
  const quiet = flags.quiet === "true" && !failed;
  console.log(quiet ? quietLine : JSON.stringify(result, null, 2));
}

/**
 * Stop before a store inside another store is opened (or created). From inside
 * `<proj>/.agent-memory/…` the project-root walk stops at the store's own `.git` and picks
 * `<proj>/.agent-memory/.agent-memory`; writes then succeeded into a store nothing else reads.
 */
function refuseNestedStore(what: string, storeDir: string): void {
  const enclosing = findEnclosingStore(storeDir);
  if (!enclosing) return;
  console.error(
    `[agent-memory] Refusing to run: the ${what} would be ${resolve(storeDir)}, which is inside the store at ${enclosing}. That would create a separate store that nothing else reads. Run the command from the project root (${dirname(enclosing)}) or pass --project-dir with the project root.`,
  );
  process.exit(1);
}

/** The store folder a search index belongs to: `<store>/.index/search.sqlite` → `<store>`. */
function indexOwner(sqlitePath: string): string {
  const dir = dirname(sqlitePath);
  return basename(dir) === ".index" ? dirname(dir) : dir;
}

async function initSystem(
  flags: Record<string, string>,
): Promise<MemorySystem> {
  const overrides: Record<string, unknown> = {};

  // Project store: explicit flag or auto-detect from cwd
  if (flags["project-dir"]) {
    overrides.baseDir = join(flags["project-dir"], ".agent-memory");
    overrides.sqlitePath = join(
      flags["project-dir"],
      ".agent-memory",
      ".index",
      "search.sqlite",
    );
  }

  // Legacy flag support
  if (flags["base-dir"]) overrides.baseDir = flags["base-dir"];
  if (flags["sqlite-path"]) overrides.sqlitePath = flags["sqlite-path"];

  // Global store: enabled by default, disabled with --no-global
  if (flags["no-global"] !== "true") {
    const globalDir = flags["global-dir"] ?? join(homedir(), ".agent-memory");
    overrides.globalDir = globalDir;
    overrides.globalSqlitePath = join(globalDir, ".index", "search.sqlite");
  }

  // A missing project store is not an error — the first call in a fresh project creates it. But it
  // is also exactly what a wrong working directory looks like, and that used to pass silently: the
  // run built an empty store and every search came back with nothing, indistinguishable from a
  // store that simply had no match. The warning goes to stderr so stdout stays parseable JSON.
  const projectDir =
    (overrides.baseDir as string | undefined) ?? findProjectRoot(process.cwd());

  // Check every place this run writes to, not only the project store: its search index (from
  // --sqlite-path, or else derived from the working directory — --base-dir alone does not move
  // it), and the global store.
  refuseNestedStore("store", projectDir);
  refuseNestedStore(
    "search index",
    indexOwner(
      (overrides.sqlitePath as string | undefined) ??
        join(findProjectRoot(process.cwd()), ".index", "search.sqlite"),
    ),
  );
  if (overrides.globalDir) {
    refuseNestedStore("global store", overrides.globalDir as string);
  }

  if (!existsSync(projectDir)) {
    console.error(
      `[agent-memory] No memory store at ${projectDir} — a new, empty one will be created. If you expected existing memories, the working directory or --project-dir points elsewhere.`,
    );
  }

  const system = createMemorySystem(overrides);
  await system.start();
  return system;
}

async function main(): Promise<void> {
  const { command, positionals, flags } = parseArgs(process.argv.slice(2));

  if (!command || command === "help") {
    console.log(`agent-memory — Persistent memory for AI agents

Commands:
  note           Save a note to memory
  search         Hybrid search across all memories; filters: --type a,b --tags x
                 --since/--until YYYY-MM-DD --sort date|score (--query optional with a filter)
  read           Read a specific memory file
  update         Update memory content (--mode replace|append, default: replace)
  forget         Delete one id, or the entries containing the query as a phrase (entry: 1, topic: up to 10)
  commit         Git commit pending changes
  store          Create individual knowledge file (v2-lite)
  connect        Create bidirectional connection (v2-lite)
  traverse       Navigate knowledge network (v2-lite)
  rebuild-index  Rebuild search index from markdown files (re-embeds all)
  consolidate    Run consolidation on session notes
  decay          Show archive candidates based on access patterns
  migrate        Run migrations (split-files)
  extensions     Manage extensions: list | install <name> | uninstall <name> | status [name]
                 (newly installed tools become callable on the next invocation)

Global flags:
  --project-dir <path>  Project root (auto-detected from .git/package.json)
  --global-dir <path>   Global memory directory (default: ~/.agent-memory)
  --no-global           Disable global store
  --global              Route writes to global store
  --quiet               One line instead of JSON for note, store, update, connect
                        (a result with success: false is still printed in full)

Examples:
  agent-memory note --content "User prefers TypeScript" --type semantic --importance medium
  agent-memory search --query "TypeScript preferences" --limit 5
  agent-memory search --type session --tags tagesplan --limit 1   # newest session tagged tagesplan
  agent-memory search --type decision --since 2026-12-01          # all decisions since that day
  agent-memory read --path "semantic/abc123.md"
  agent-memory update --path "semantic/abc123.md" --content "Nachtrag" --reason "Ergaenzung" --mode append
  agent-memory store --title "Webhook statt Polling" --type decision --content "..."
  agent-memory connect --source dec-001 --target inc-001 --type related
  agent-memory traverse --start dec-001 --direction both
  agent-memory commit --message "Session notes" --type consolidate
  agent-memory migrate --step split-files
  agent-memory migrate --step namespace-tags
  agent-memory migrate --step discover-connections`);
    process.exit(0);
  }

  // Handle migrate command separately (no MemorySystem needed)
  if (command === "migrate") {
    const step = requireFlag(flags, "step");
    // findProjectRoot() already returns <root>/.agent-memory
    // --project-dir is a raw directory, needs .agent-memory appended
    const baseDir = flags["project-dir"]
      ? join(flags["project-dir"], ".agent-memory")
      : findProjectRoot(process.cwd());
    refuseNestedStore("store", baseDir);

    switch (step) {
      case "split-files": {
        const results = migrateSplitFiles(baseDir);
        console.log(JSON.stringify(results, null, 2));
        break;
      }
      case "namespace-tags": {
        const results = migrateNamespaceTags(baseDir);
        console.log(JSON.stringify(results, null, 2));
        break;
      }
      case "discover-connections": {
        const results = await migrateDiscoverConnections(baseDir);
        console.log(JSON.stringify(results, null, 2));
        break;
      }
      default:
        console.error(
          `Unknown migration step: ${step}. Available: split-files, namespace-tags, discover-connections`,
        );
        process.exit(1);
    }
    process.exit(0);
  }

  let system: MemorySystem | null = null;

  try {
    system = await initSystem(flags);

    // Determine target store for write operations
    const useGlobal = flags.global === "true" && system.globalStore;

    switch (command) {
      case "note": {
        const result = await system.note({
          content: requireFlag(flags, "content"),
          type: (flags.type ?? "semantic") as
            | "semantic"
            | "episodic"
            | "procedural",
          importance: (flags.importance ?? "medium") as
            | "high"
            | "medium"
            | "low",
        });
        report(flags, result, `noted ${result.noteId}`);
        break;
      }

      case "search": {
        const listFlag = (name: string) =>
          flags[name]
            ? flags[name]
                .split(",")
                .map((t) => t.trim())
                .filter(Boolean)
            : undefined;
        const types = listFlag("type");
        const hasFilter =
          types !== undefined ||
          flags.tags !== undefined ||
          flags.since !== undefined ||
          flags.until !== undefined ||
          (flags["connected-to"] ?? flags.connected_to) !== undefined;
        // Without a filter --query stays required (an empty call must not list the store).
        const query =
          flags.query !== undefined || !hasFilter
            ? requireFlag(flags, "query")
            : undefined;
        for (const name of ["since", "until"] as const) {
          const v = flags[name];
          if (
            v !== undefined &&
            (valuelessFlags.has(name) || !/^\d{4}-\d{2}-\d{2}$/.test(v))
          ) {
            console.error(
              `Invalid --${name}: ${v} (expected a date as YYYY-MM-DD)`,
            );
            process.exit(1);
          }
        }
        const sort = flags.sort;
        if (sort !== undefined && sort !== "date" && sort !== "score") {
          console.error(`Invalid --sort: ${sort} (expected date or score)`);
          process.exit(1);
        }
        if (
          flags.type !== undefined &&
          (valuelessFlags.has("type") || !types?.length)
        ) {
          console.error("Missing value for --type");
          process.exit(1);
        }
        // Leere Shell-Variable: `--tags` ohne Wert oder `--tags ""` filterte sonst nach "true" bzw. gar nicht.
        if (
          flags.tags !== undefined &&
          (valuelessFlags.has("tags") ||
            !flags.tags.split(",").some((t) => t.trim()))
        ) {
          console.error("Missing value for --tags");
          process.exit(1);
        }
        let result: Awaited<ReturnType<MemorySystem["search"]>>;
        try {
          result = await system.search({
            query,
            types,
            since: flags.since,
            until: flags.until,
            sort: sort as "date" | "score" | undefined,
            limit: numberFlag(flags, "limit", "positive-int", MAX_SEARCH_LIMIT),
            minScore: numberFlag(flags, "min-score", "score"),
            tags: flags.tags
              ? flags.tags
                  .split(",")
                  .map((t) => t.trim())
                  .filter(Boolean)
              : undefined,
            connected_to: flags["connected-to"] ?? flags.connected_to,
          });
        } catch (error) {
          // Bad --type or date reaches here; name the flag the way the user typed it.
          const message = (error as Error).message
            .replace(/^Unknown type:/, "Invalid --type:")
            .replace(/^Invalid (since|until):/, "Invalid --$1:");
          console.error(message);
          process.exit(1);
        }
        console.log(JSON.stringify(result, null, 2));
        break;
      }

      case "read": {
        const result = await system.read({
          path: requireFlag(flags, "path"),
        });
        console.log(JSON.stringify(result, null, 2));
        break;
      }

      case "update": {
        // Reject an unknown --mode instead of silently falling back to "replace". This flag decides
        // whether the existing body survives; a typo used to overwrite the file without a word.
        const mode = flags.mode ?? "replace";
        if (mode !== "replace" && mode !== "append") {
          console.error(
            `Invalid --mode: ${mode} (expected "replace" or "append")`,
          );
          process.exit(1);
        }
        const path = requireFlag(flags, "path");
        const result = await system.update({
          path,
          content: requireFlag(flags, "content"),
          reason: requireFlag(flags, "reason"),
          mode,
        });
        report(
          flags,
          result,
          result.indexed
            ? `updated ${path}`
            : `updated ${path} (file written, search index NOT updated)`,
        );
        break;
      }

      case "forget": {
        // Reject anything but entry/topic: forget() treats every scope other than exactly "entry"
        // as topic, so "--scope Entry" or a bare "--scope" deleted up to ten entries instead of one.
        const scope = flags.scope ?? "entry";
        if (scope !== "entry" && scope !== "topic") {
          console.error(
            `Invalid --scope: ${scope} (expected "entry" or "topic")`,
          );
          process.exit(1);
        }
        const result = await system.forget({
          query: requireFlag(flags, "query"),
          scope,
          confirm: flags.confirm === "true",
        });
        console.log(JSON.stringify(result, null, 2));
        break;
      }

      case "commit": {
        const result = await system.commit({
          message: requireFlag(flags, "message"),
          type: (flags.type ?? "consolidate") as
            | "semantic"
            | "episodic"
            | "procedural"
            | "consolidate"
            | "archive",
        });
        console.log(JSON.stringify(result, null, 2));
        break;
      }

      case "store": {
        const result = await system.memoryStore({
          title: requireFlag(flags, "title"),
          type: (flags.type ?? "note") as
            | "decision"
            | "incident"
            | "entity"
            | "pattern"
            | "workflow"
            | "note",
          content: requireFlag(flags, "content"),
          tags: flags.tags
            ? flags.tags.split(",").map((t) => t.trim())
            : undefined,
        });
        report(flags, result, `stored ${result.id} ${result.file_path}`);
        break;
      }

      case "connect": {
        const result = await system.memoryConnect({
          source_id: requireFlag(flags, "source"),
          target_id: requireFlag(flags, "target"),
          type: (flags.type ?? "related") as
            | "related"
            | "builds_on"
            | "contradicts"
            | "part_of"
            | "supersedes",
          note: flags.note,
        });
        report(
          flags,
          result,
          `connected ${flags.source} -> ${flags.target} (${flags.type ?? "related"})`,
        );
        break;
      }

      case "traverse": {
        const result = await system.memoryTraverse({
          start_id: requireFlag(flags, "start"),
          direction: (flags.direction ?? "both") as
            | "outgoing"
            | "incoming"
            | "both",
          depth: numberFlag(flags, "depth", "positive-int"),
        });
        console.log(JSON.stringify(result, null, 2));
        break;
      }

      case "rebuild-index": {
        console.error("Rebuilding index from markdown files...");
        const result = await system.rebuildIndex();
        console.error(
          `Rebuild complete: ${result.totalDocuments} docs, ${result.totalEmbeddings} embeddings, ${result.knowledgeEntries} knowledge entries (${(result.elapsed / 1000).toFixed(1)}s)`,
        );
        console.log(JSON.stringify(result, null, 2));
        break;
      }

      case "consolidate": {
        const result = await system.consolidate({
          dryRun: flags["dry-run"] === "true",
        });
        console.log(JSON.stringify(result, null, 2));
        break;
      }

      case "decay": {
        const maxAge = flags["max-age"]
          ? Number.parseInt(flags["max-age"], 10)
          : undefined;
        const minAccess = flags["min-access"]
          ? Number.parseInt(flags["min-access"], 10)
          : undefined;
        if (
          (maxAge !== undefined && Number.isNaN(maxAge)) ||
          (minAccess !== undefined && Number.isNaN(minAccess))
        ) {
          console.error("--max-age and --min-access must be valid integers.");
          process.exit(1);
        }
        const result = await system.getArchiveCandidates({
          maxAgeDays: maxAge,
          minAccessCount: minAccess,
        });
        console.log(JSON.stringify(result, null, 2));
        break;
      }

      case "extensions": {
        const sub = positionals[0];
        if (sub === "list") {
          console.log(JSON.stringify(system.listExtensions(), null, 2));
        } else if (sub === "install") {
          const name = positionals[1];
          if (!name) {
            console.error("Usage: agent-memory extensions install <name>");
            process.exit(1);
          }
          await system.installExtensionByName(name);
          console.error(`Installed extension: ${name}`);
        } else if (sub === "uninstall") {
          const name = positionals[1];
          if (!name) {
            console.error("Usage: agent-memory extensions uninstall <name>");
            process.exit(1);
          }
          await system.uninstallExtensionByName(name);
          console.error(`Uninstalled extension: ${name}`);
        } else if (sub === "status") {
          const name = positionals[1];
          if (!name) {
            // No name → list all with installed state.
            console.log(JSON.stringify(system.listExtensions(), null, 2));
          } else {
            const status = system.extensionStatus(name);
            if (!status) {
              console.error(`Unknown extension: ${name}`);
              process.exit(1);
            }
            console.log(JSON.stringify(status, null, 2));
          }
        } else {
          console.error(
            "Usage: agent-memory extensions <list|install|uninstall|status> [name]",
          );
          process.exit(1);
        }
        break;
      }

      default: {
        // Variante A: extension tools dispatch as CLI subcommands. The loaded
        // extensions expose a tool map; if `command` matches a tool, run it with
        // the parsed flags as input.
        const dispatch = buildExtensionDispatch(system.getLoadedExtensions());
        const handler = dispatch.get(command);
        if (handler) {
          const result = await handler(flags);
          console.log(JSON.stringify(result, null, 2));
          break;
        }
        console.error(
          `Unknown command: ${command}. Run "agent-memory help" for usage.`,
        );
        process.exit(1);
      }
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  } finally {
    if (system) {
      system.searchIndex.close();
      if (system.globalSearchIndex) {
        system.globalSearchIndex.close();
      }
    }
  }
}

main();
