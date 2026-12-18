# Agent Memory

Give your AI agent a memory that persists across sessions.

Agent Memory stores knowledge as **Markdown files** you can read, edit, and version — just like [Obsidian](https://obsidian.md), but built for agents. It finds relevant memories through **hybrid search** that combines full-text search (FTS5) with vector similarity (local embeddings, no API calls) and connects them in a **knowledge graph** with bidirectional links.

Everything runs locally. No cloud, no API keys, no external services.

### Key Features

- **Markdown-first** — Human-readable files with YAML frontmatter. Your data, your format.
- **Hybrid search** — BM25 keyword matching + cosine vector similarity, merged via Reciprocal Rank Fusion.
- **Local embeddings** — Runs a MiniLM model on your machine via ONNX. Zero network calls.
- **Knowledge graph** — Bidirectional connections between entries with automatic discovery.
- **Git versioning** — Every change committed with semantic messages via pure-JS git.
- **Per-project + global** — Project-scoped memories with a shared global knowledge base.

```bash
bun install
bun run typecheck
```

Do not run the full test suite — see [Commands](#commands). Tests run per module.

## How It Works

```
                        createMemorySystem()
                                │
                ┌───────────────┼───────────────┐
                │               │               │
          ┌───────────────┐┌──────────┐   ┌────────────┐
          │  Tools API    ││Lifecycle │   │ Internals  │
          │               ││          │   │            │
          ├───────────────┤├──────────┤   ├────────────┤
          │ note          ││ start    │   │ store      │
          │ search        ││ stop     │   │ search     │
          │ read          │└──────────┘   │ git        │
          │ update        │               │ embedding  │
          │ forget        │               └────────────┘
          │ commit        │
          │───────────────│
          │ memoryStore   │  knowledge
          │ memoryConnect │  graph
          │ memoryTraverse│
          └───────┬───────┘
                  │
      ┌───────────┼───────────┬───────────┐
      │           │           │           │
  ┌────────┐ ┌────────┐ ┌─────────┐ ┌──────────┐
  │ Memory │ │ Search │ │   Git   │ │Embedding │
  │ Store  │ │ Index  │ │ Manager │ │ Engine   │
  ├────────┤ ├────────┤ ├─────────┤ ├──────────┤
  │ .md    │ │ FTS5   │ │isomor-  │ │MiniLM-L12│
  │ files  │ │sqlite- │ │phic-git │ │384 dims  │
  │ YAML   │ │vec RRF │ │         │ │local     │
  └────────┘ └────────┘ └─────────┘ └──────────┘
```

## Architecture

Five isolated modules plus an orchestrator, an extension runtime, and migrations. Modules never import from each other — the orchestrator in `src/index.ts` is the sole wiring point.

```
src/
├── index.ts              Orchestrator — createMemorySystem()
├── cli.ts                CLI entry point — agent-memory <command>
├── memory/
│   ├── store.ts          File-based CRUD with YAML frontmatter
│   ├── parser.ts         Re-exports the markdown parser (now in shared/)
│   └── types.ts          MemoryStore interface
├── search/
│   ├── index.ts          FTS5 + sqlite-vec hybrid search; extensionDb() accessor
│   ├── schema.sql        SQLite table definitions (memories, knowledge, connections, tags)
│   └── types.ts          SearchIndex interface
├── git/
│   ├── manager.ts        Git versioning via isomorphic-git
│   └── types.ts          GitManager interface
├── embedding/
│   ├── engine.ts         Local embeddings via @huggingface/transformers
│   └── types.ts          EmbeddingEngine interface
├── extensions/
│   ├── types.ts          Extension, ExtensionContext, MemoryAPI interfaces
│   ├── registry.ts       AVAILABLE_EXTENSIONS (explicit, no folder scan)
│   ├── manager.ts        install / uninstall lifecycle
│   ├── loader.ts         Startup discovery, knowledge-type registration, onStartup
│   ├── facade.ts         MemoryAPI facade over the orchestrator
│   ├── frontmatter.ts    ext.<name> namespace cleanup
│   ├── tool-registry.ts  CLI tool dispatch (Variante A)
│   └── examples/bookmark.ts  Reference extension
├── migration/
│   ├── split-files.ts    Split bulk .md into individual knowledge files
│   ├── namespace-tags.ts Convert flat tags to hierarchical namespaces
│   └── discover-connections.ts  Auto-discover related entries via search
└── shared/
    ├── types.ts          Shared domain types (Memory, SearchResult, ExtensionDB, ...)
    ├── markdown.ts       Markdown + YAML parsing/serialization
    ├── knowledge-types.ts  Runtime registry of knowledge types (core + extension)
    ├── config.ts         MemoryConfig + defaults
    ├── errors.ts         Custom error classes
    └── utils.ts          Helpers (slugify, parseId, knowledgeTypeDir, ...)
```

## Modules

### Memory Store

Each memory is a Markdown file with YAML frontmatter, organized by type:

```
<project>/.agent-memory/
├── core/           System identity, persistent instructions
├── semantic/       Facts, knowledge, learned concepts
├── episodic/       Session logs, conversations, events
└── procedural/     How-tos, workflows, patterns
```

A memory file looks like this:

```markdown
---
id: a1b2c3d4-...
title: TypeScript Tips
type: semantic
tags: [typescript, programming]
importance: high
createdAt: 1706000000000
updatedAt: 1706000000000
lastAccessedAt: 1706000000000
source: agent-session
---
TypeScript generics allow you to write reusable, type-safe functions.
```

### Knowledge Graph

Entries are organized into structured knowledge types with sequential IDs, bidirectional connections, and hierarchical namespace tags.

#### Knowledge Types

| Type | Prefix | Directory | Description |
|------|--------|-----------|-------------|
| `decision` | `dec` | `semantic/decisions/` | Architectural and design decisions |
| `entity` | `entity` | `semantic/entities/` | People, tools, services, concepts |
| `note` | `note` | `semantic/notes/` | General knowledge and facts |
| `incident` | `inc` | `episodic/incidents/` | Bugs, outages, debugging sessions |
| `session` | `session` | `episodic/sessions/` | Work sessions and conversation logs |
| `pattern` | `pat` | `procedural/patterns/` | Recurring patterns and best practices |
| `workflow` | `wf` | `procedural/workflows/` | Step-by-step processes and how-tos |

#### Directory Structure

```
<project>/.agent-memory/
├── semantic/
│   ├── decisions/       dec-001-webhook-statt-polling.md
│   ├── entities/        entity-001-stenciljs.md
│   └── notes/           note-001-typescript-tips.md
├── episodic/
│   ├── incidents/       inc-001-api-timeout.md
│   └── sessions/        session-001-refactoring.md
└── procedural/
    ├── patterns/        pat-001-factory-pattern.md
    └── workflows/       wf-001-deploy-pipeline.md
```

#### Frontmatter

```markdown
---
id: dec-001
title: Webhook statt Polling
type: decision
tags: [tech/api, patterns/integration]
created: "2025-06-15"
updated: "2025-06-15"
connections:
  - target: inc-001
    type: related
    note: Triggered by API timeout incident
  - target: pat-002
    type: builds_on
---
We switched from polling to webhooks because...
```

Sequential IDs (`dec-001`), string dates (`YYYY-MM-DD`), hierarchical namespace tags (`tech/api`), and inline connections.

#### Connections

| Type | Inverse | Description |
|------|---------|-------------|
| `related` | `related` | General bidirectional relationship |
| `builds_on` | `extended_by` | Entry extends or refines another |
| `contradicts` | `contradicts` | Entries conflict or supersede reasoning |
| `part_of` | `contains` | Entry is a component of another |
| `supersedes` | `superseded_by` | Entry replaces an older one |

Connections are always **bidirectional** — creating `dec-001 --builds_on--> pat-002` automatically creates `pat-002 --extended_by--> dec-001`.

#### Connection Discovery

When you store a new entry, the system automatically searches for related existing entries using FTS5 + vector similarity and suggests connections. This keeps the knowledge graph growing organically.

### Search Index

Hybrid search combining three signals via [Reciprocal Rank Fusion](https://plg.uwaterloo.ca/~gvcormac/cormacksigir09-rrf.pdf):

```
                    Query: "TypeScript generics"
                              │
                ┌─────────────┴─────────────┐
                │                           │
          ┌───────────┐               ┌───────────┐
          │   FTS5    │               │sqlite-vec │
          │   BM25    │               │  cosine   │
          │  (text)   │               │(semantic) │
          └─────┬─────┘               └─────┬─────┘
                │                           │
                │  Rank 1: doc_a            │  Rank 1: doc_b
                │  Rank 2: doc_c            │  Rank 2: doc_a
                │  Rank 3: doc_b            │  Rank 3: doc_d
                │                           │
                └─────────────┬─────────────┘
                              │
                  Reciprocal Rank Fusion
                  score = w_fts / (k + rank_fts)
                       + w_vec / (k + rank_vec)
                       + w_rec * recency_factor
                              │
                    ┌─────────┴────────┐
                    │  Merged Results  │
                    ├──────────────────┤
                    │  1. doc_a  1.00  │
                    │  2. doc_b  0.94  │
                    │  3. doc_d  0.04  │
                    │  4. doc_c  0.00  │
                    └──────────────────┘
```

Default weights: FTS 0.4 / Vector 0.55 / Recency 0.05 (`src/shared/config.ts`, configurable).
The merged scores above are what these weights give at `limit 5` (k = 3, substitute
rank 16, equal recency), after min-max normalisation.

A document found by only one of the two channels still needs a rank for the other
one. That substitute rank is `poolSize + 1` (`poolSize = limit * 3`) for both
channels — deliberately not the length of the individual result list. The vector
search has no notion of "no match", so it fills the pool whenever enough vectors
are indexed; full-text search returns only entries whose words or word stems match.
A length-based substitute therefore made "missing from full-text" score almost as
well as an actual full-text rank 1 whenever the query was rare, and buried exact
matches. The substitute can change results whenever a list is shorter than the pool
(for entries missing from that list); in a fully embedded store, entries that match
the query words can only move up.

**Exact matches first.** An entry whose title or text contains every query word
literally comes before every entry that does not (`exactMatch: true` in the
output); within both groups the order is the hybrid one. The scores cannot do this
on their own: the vector search has no notion of "contains the word", and with the
vector weight above the full-text weight a close neighbour without the word often
outscored the entries that had it. To find a name or term, search for it alone — every
query word has to be in the entry, so a whole question rarely has an exact match. What
counts as "contains":

- **Every word**, in any order and any distance apart. A word is what the query
  separates by spaces; one with punctuation inside — a date like `2026-09-15`, an id
  like `dec-012`, `KI-Agent` — counts only with its parts in that order and nothing but
  spaces or punctuation between them. One-letter words are ignored.
- **Case and umlaut spelling do not matter.** `Grün`, `grün` and `Gruen` are the same
  word, so are `Größe` and `Groesse`; other accents on Latin letters are dropped
  (`é` = `e`). Vowel signs of other scripts stay part of the word.
- **Words of up to three letters only as a whole word** (`KI` is not in `Kinder`,
  `Tür` not in `Türkei` — letters as typed). Longer words also count inside a
  compound: `Kontingent` is in `Wochenkontingent`, `Backup` in `Backups`.
- **Title and text only**, not tags. A title hit does not rank above a text hit.

The candidates are the full-text and vector pools, as before, plus what a second
full-text query finds for the check: every spelling of each word (`Rückmeldung` and
`Rueckmeldung`, `Fußgaenger` and `Fussgänger`, also inside `KI-Übersicht`), words of
four or more letters also at the start of a longer word (`Backups`,
`Kontingentgrenze`), a date or id as one phrase. Only entries that pass the check are
added — rows that fail it, like the `Grund…` that `grün` also matches, are skipped
(it reads up to 1000 rows) —
and they do not change the other entries' scores: a search without an exact match
ranks exactly as before. The index is unchanged. An entry that has the word only at the end of a longer word
(`Wochenkontingent`) is a candidate only if the vector search brings it in. Tag and
connection filters (`--tags`, `--connected-to`) apply before exact matches move up
and the list is cut, so entries outside the filter cannot take its places.

`exactMatch` is looser than what `forget` deletes: `forget` needs the query as a
phrase — whole words, in order — and does not treat `ä` and `ae` as the same. An
entry with `exactMatch: true` is not necessarily one `forget` with the same query
would remove; forget by id when in doubt.

**What the score means.** Scores are min-max normalised over each store's candidate
pool, before `minScore`, `limit` and tag or connection filters: the best candidate
gets `1.0` even when nothing matches well, and — with at least two different scores —
the worst gets `0.0` (a single candidate, or all-equal scores, all get `1.0`).
A score orders the results of one search within the exact matches and within the
rest — an exact match can score lower than a result below it. An exact match found only
by the second query is placed on its store's scale, clamped to 0–1, without moving it. It is not a relevance
measure and cannot be compared across searches. `minScore` filters on this
normalised value, but never drops an exact match; for all other results it can
still drop the weakest one (#9). `search()` — and so the CLI — uses `minScore 0.3`
unless one is given (`--min-score`); the config default of `0.1` only applies when
`searchHybrid` is called directly.

**`limit` is part of the ranking**, not just the length of the answer: it sets the
candidate pool (`limit * 3`), the RRF constant `k` (capped at `poolSize / 4`) and the
substitute rank. The same query can order its top results differently at
`--limit 5` and `--limit 30`, and a search with `--tags` or `--connected-to` (which
ranks as if the limit were five times larger) can order shared hits differently from
one without.

### Access tracking and decay

**Only `read` counts as an access.** Reading a knowledge entry (`read --path …`, `read()` in the
API) sets its `last_accessed` to now and adds 1 to its `access_count`, in the index of the store
the file was read from. Only knowledge entries (`store`, `import`, consolidation) have these
counters; session notes written with `note` have none, so reading them counts nothing and
`decay` does not look at them. `search` itself writes nothing: appearing in a result list is not
an access, and on an up-to-date store a search leaves the files and the search index of both
stores unchanged (#11; SQLite's transient `-shm` file aside). Like every command, opening a
store can still write: once, to create a missing store or upgrade an older index schema or
extension registry after an update; on every start, if an installed extension's startup hook
writes; and in a git project it adds the store directory to the project's `.gitignore` if it
is not listed there yet. Pass `--track` (or `--track true`; `track: true` in the API) to count every
returned hit as accessed, as `search` did before. Any other value (`--track false`) counts
nothing. The extension facade's
`search` does not count either; its `read(id)` is an index lookup, not an access.

**`decay` uses these counters and only proposes.** `decay` (`getArchiveCandidates()`) looks at
the knowledge entries of the project store and lists an entry unless it was read at least
`--min-access` times (default 2) **and** its last access — or, if it was never read, its creation —
is less than `--max-age` days ago (default 90; ×2 for decisions and patterns, ×1.5 for incidents
and workflows). An entry read fewer than `--min-access` times is therefore always listed, however
new it is. Entries with active connections are listed as `connected_but_stale` (review rather
than archive), the rest as `archive_candidate`. `decay` never deletes, moves, archives or changes
anything; acting on a candidate (`forget`, `update`) is up to the caller.

`rebuild-index` resets every entry's `access_count` to 0 and clears `last_accessed` (#15).

**Existing stores.** Counters already in a store stay as they are; from now on they only grow
when an entry is read, so entries that were only found by searches fall behind and `decay` lists
noticeably more of them. Whoever wants the old counting passes `--track` to `search`
(`track: true`); nothing in the store is rewritten.

### Git Manager

Every change is versioned with semantic commit messages:

```
[semantic]    Add TypeScript tips
[episodic]    Record debugging session
[procedural]  Update deployment workflow
[consolidate] Session abc123: 5 notes captured
[archive]     Archive old episodic memories
```

Pure JavaScript git via `isomorphic-git` — no native git binary required.

### Embedding Engine

Local-only embeddings, no API calls:

| Property     | Value                    |
|-------------|--------------------------|
| Model       | `Xenova/paraphrase-multilingual-MiniLM-L12-v2` |
| Dimensions  | 384                      |
| Pooling     | Mean                     |
| Normalization | L2                     |
| Runtime     | ONNX (via @huggingface/transformers) |

Lazy-loaded on first use. Subsequent calls are instant.

### Extensions

A plugin layer that adds domain-specific data and tools **without changing the core schema**. Each extension gets its own SQLite table and its own `ext.<name>` frontmatter namespace; install and uninstall are clean (no leftover data).

```
Extension = own table (<name>_meta, FK → knowledge.id ON DELETE CASCADE)
          + own frontmatter namespace (ext.<name>:)
          + own knowledge types (e.g. "transaction", "idea")
          + own tools (dispatched as `agent-memory <tool> --flags`)
```

Extensions reach the core only through a narrow `MemoryAPI` facade plus a scoped DB accessor — they never import core modules directly. They bind to the project store only. Adding one is a single entry in `src/extensions/registry.ts`; the reference implementation lives in `src/extensions/examples/bookmark.ts`.

```bash
agent-memory extensions list              # available + installed state
agent-memory extensions install bookmark  # create table, register types, run onInstall
agent-memory extensions status bookmark   # version, installed_at, table, row count, tools
agent-memory extensions uninstall bookmark  # drop table + clean ext.bookmark frontmatter
```

Uninstall removes the extension's table, registry row, and `ext.<name>` frontmatter blocks — knowledge entries, connections, tags, and git history all remain (they belong to the core). Deleting a knowledge entry (`forget`) cascades to the extension's row automatically.

#### Private extensions (outside the package)

An extension does not have to live in this repo. A project keeps it in its own code and writes a small start
file that runs the normal CLI with it:

```ts
// memory.ts in your project
import { runCli } from "agent-memory/cli";
import { myExtension } from "./my-extension.ts";

await runCli(process.argv.slice(2), { extensions: [myExtension] });
```

`bun memory.ts …` then takes every command and flag of `agent-memory`, and `myExtension` is available like a
built-in one (`extensions install`, its tools as subcommands, `extensions uninstall`). There is no folder scanning and
no dynamic import: the start file names its extensions in code. The normal `agent-memory` command keeps working on the
same store: it does not load the private extension's code (no tools, not listed), but it knows its entry types
and id prefixes, which `extensions install` records in the store. So `rebuild-index` keeps the extension's
entries, and `forget --query log-001` deletes exactly that entry. After `extensions uninstall`, `rebuild-index`
stops without changing anything while entries of the removed type are left; install the extension again first.
A working example is in
[`examples/private-extension/`](examples/private-extension/).

## CLI

All commands output JSON — except `note`, `store`, `update` and `connect` with `--quiet`,
which print one line (e.g. `stored dec-012 semantic/decisions/dec-012-….md`). Errors go to
stderr with exit code 1. `--quiet` only shortens stdout: warnings such as "No memory store at …
a new, empty one will be created" still go to stderr, and a result with `success: false` is
printed in full.

```bash
# Save a note
bun run cli -- note --content "User prefers TypeScript" --type semantic --importance medium

# Search memories
bun run cli -- search --query "TypeScript preferences" --limit 5

# Search with tags and graph filters
bun run cli -- search --query "API integration" --tags "tech/api" --connected-to dec-001

# Filter without a query: newest first, no model load (default limit 10)
bun run cli -- search --type session --tags tagesplan --limit 1      # newest session tagged "tagesplan"
bun run cli -- search --type decision --since 2026-12-01             # all decisions created since that day
bun run cli -- search --type decision,incident --since 2026-11-01 --until 2026-11-30

# A query, ordered by date instead of score
bun run cli -- search --query "webhook" --sort date

# search only reads; --track counts the hits as accessed (as search did before #11)
bun run cli -- search --query "webhook" --track

# Read a specific memory (counts as an access: last_accessed, access_count)
bun run cli -- read --path "semantic/abc123.md"

# List archive candidates by access (only read counts); lists only, never deletes or archives
bun run cli -- decay --max-age 90 --min-access 2

# Update a memory (replaces the body)
bun run cli -- update --path "semantic/abc.md" --content "New content" --reason "Updated info"

# Append to a memory instead of replacing it
bun run cli -- update --path "semantic/abc.md" --content "One more paragraph" --reason "Addendum" --mode append

# Forget a memory
bun run cli -- forget --query "outdated info" --scope entry --confirm

# Commit changes to git
bun run cli -- commit --message "Session notes" --type consolidate

# Store a knowledge entry
bun run cli -- store --title "Webhook statt Polling" --type decision \
  --content "We switched to webhooks because..." --tags "tech/api,patterns/integration"

# Store many entries in one run (model loads once, contents are embedded in batches)
# Each file: a JSON array of {"type", "title", "tags"?, "content", "connections"?}.
# All files are checked before anything is written, connections included: each needs a known
# type and a target that is already in the store (not an entry of the same import).
# An entry the store already holds (same type, title and content) is skipped, so a broken
# run can simply be started again.
bun run cli -- import entries-1.json entries-2.json --quiet   # → imported 445 stored, 0 skipped

# Connect two entries
bun run cli -- connect --source dec-001 --target inc-001 --type related --note "Related incident"

# Traverse the knowledge graph
bun run cli -- traverse --start dec-001 --direction both --depth 2

# Run a migration step
bun run cli -- migrate --step split-files
bun run cli -- migrate --step namespace-tags
bun run cli -- migrate --step discover-connections

# Manage extensions
bun run cli -- extensions list
bun run cli -- extensions install bookmark
bun run cli -- extensions status bookmark
bun run cli -- extensions uninstall bookmark

# Call an extension tool (dispatched by name)
bun run cli -- bookmark_add --title "Anthropic" --url "https://anthropic.com" --priority 5
```

Global flags:

```
--project-dir <path>  Project root (auto-detected from .git/package.json)
--global-dir <path>   Global memory directory (default: ~/.agent-memory)
--no-global           Disable global store
--global              Route writes to global store
--quiet               One line instead of JSON for note, store, update, connect, import
```

Search filters (combine with AND; `--query` is optional once a filter is given):

```
--type <a,b>          Knowledge types (decision, incident, entity, pattern, workflow, note, session, or an
                      extension type); any of them
--tags <a,b>          Tags, hierarchical ("tech" matches "tech/ai"); any of them
--since <YYYY-MM-DD>  Created on or after this day
--until <YYYY-MM-DD>  Created on or before this day
--sort date|score     Default: score with a query, date (newest created first) without one. With a query,
                      date orders the best 5 × limit matches by date
```

Every result of an entry in the knowledge graph also carries `knowledgeType` (e.g. `decision`) and `created`
(`YYYY-MM-DD`). `type` keeps its meaning: the memory type (`semantic`, `episodic`, `procedural`).

`--type`, `--since`, `--until` and `--sort date` read the knowledge graph, so they apply to entries written
with `store` (or `import`, or an extension). A session note written with `note` has no knowledge type and no
created date there: these filters leave it out, and `--sort date` puts it after every dated hit.

### Example output

```json
{
  "results": [
    {
      "content": "User prefers TypeScript over JavaScript",
      "source": "semantic/abc123.md",
      "score": 1,
      "exactMatch": false,
      "type": "semantic",
      "lastAccessed": "2025-01-15T10:30:00.000Z",
      "storeSource": "project"
    }
  ],
  "totalFound": 1
}
```

## Claude Code Skill

A built-in skill at `.claude/skills/memory/SKILL.md` teaches Claude when and how to use the memory system. Claude automatically:

- Saves user preferences and important facts
- Searches past memories when context would help
- Commits changes at the end of productive sessions

Use `/memory` in Claude Code to invoke it manually, or let Claude trigger it automatically.

## Per-Project Store

Memories are stored **per project** in `.agent-memory/` at the project root. The project root is auto-detected by walking up from `cwd` looking for `.git/` or `package.json`.

The store has its own `.git/`, so from *inside* `.agent-memory/` that walk would stop at the store
itself and pick `.agent-memory/.agent-memory/`. The CLI refuses that: if the project store, its
search index or the global store would lie inside another store, it exits with code 1, names the
enclosing store and the project root, and creates nothing. Run it from the project root or pass
`--project-dir`.

```
my-project/
├── .git/                     Project repo
├── .gitignore                .agent-memory/ auto-added on first use
├── src/
└── .agent-memory/            Project-specific memories
    ├── .git/                 Memory versioning (separate repo)
    ├── .index/search.sqlite  Search index
    ├── core/
    ├── semantic/
    │   ├── decisions/        Knowledge files
    │   ├── entities/
    │   └── notes/
    ├── episodic/
    │   ├── incidents/
    │   └── sessions/
    └── procedural/
        ├── patterns/
        └── workflows/
```

A **global store** at `~/.agent-memory/` is also searched by default. Use it for cross-project knowledge (preferences, general patterns). Search results include `storeSource: "project" | "global"` so you know where each result came from.

- `.gitignore` is auto-managed: `.agent-memory/` is added to the project's `.gitignore` on first use
- Write operations default to the project store. Use `--global` to write to the global store
- Use `--no-global` to skip the global store in search

## Library API

### Installation

```bash
# From GitHub (no npm publish required)
bun add github:fitznerIO/agent-memory

# From npm (after publishing)
bun add agent-memory

# Local development
bun link          # in agent-memory/
bun link agent-memory  # in your project/
```

### Usage

```typescript
import { createMemorySystem } from "agent-memory";
import type { MemorySearchInput, MemoryConfig } from "agent-memory";

const memory = createMemorySystem({
  baseDir: "/path/to/memory",
});

await memory.start();

// Save a session note
await memory.note({
  content: "User prefers TypeScript over JavaScript",
  type: "semantic",
  importance: "medium",
});

// Hybrid search
const results = await memory.search({
  query: "TypeScript preferences",
  limit: 5,
});

// Store a knowledge entry
const entry = await memory.memoryStore({
  title: "Webhook statt Polling",
  type: "decision",
  content: "We switched to webhooks because...",
  tags: ["tech/api", "patterns/integration"],
  connections: [{ target: "inc-001", type: "related" }],
});
// → { id: "dec-001", file_path: "semantic/decisions/dec-001-webhook-statt-polling.md",
//     suggested_connections: [...], existing_tags: [...] }

// Connect two entries
await memory.memoryConnect({
  source_id: "dec-001",
  target_id: "pat-002",
  type: "builds_on",
});
// → { success: true, inverse_type: "extended_by" }

// Traverse the knowledge graph
const graph = await memory.memoryTraverse({
  start_id: "dec-001",
  direction: "both",
  depth: 2,
});
// → { results: [{ id: "inc-001", title: "API Timeout", type: "incident",
//                  connection_type: "related", distance: 1 }, ...] }

// Search with tags and graph filters
const filtered = await memory.search({
  query: "API integration",
  tags: ["tech/api"],
  connected_to: "dec-001",
});

await memory.commit({
  message: "Capture user preferences",
  type: "semantic",
});

await memory.stop();
```

| Method | Input | Description |
|--------|-------|-------------|
| `note` | `{ content, type, importance }` | Save a session note |
| `search` | `{ query, type?, limit?, minScore?, tags?, connected_to?, track? }` | Hybrid search across all memories. Read-only; `track: true` counts the hits as accessed |
| `read` | `{ path }` | Read a specific memory file; counts as an access (`last_accessed`, `access_count`) |
| `update` | `{ path, content, reason, mode? }` | Update content + auto-reindex. `mode: "append"` keeps the existing body and adds to it; default is `"replace"` |
| `forget` | `{ query, scope, confirm }` | Works on the project store only. A `query` that is one entry id deletes exactly that entry, or nothing if no entry has it; if several files have that id, nothing is deleted and the message names them. An id is a registered prefix and a number (`dec-012`, `note 130`, `note #130`, `DEC‑012`, `note #١٣٠`; the prefixes are `dec`, `entity`, `inc`, `pat`, `wf`, `note`, `session` and those of installed extensions) or a UUID. Case, any spaces or punctuation between the parts, digits of any script and surrounding punctuation are ignored. A prefix and a number always count as an id (`session 3`), even if an entry contains those words as text; `gpt-5`, with no registered prefix, is text. A query that contains ids in a list or a sentence is refused. Any other `query` matches entries whose title or text contains it as a phrase: its words as whole words, in order, only spaces or punctuation between them, case-insensitive (`rat` does not match `rater`; a stem-only match is not enough). `forget` never picks from the matches: `scope: "entry"` deletes the one matching entry, `"topic"` up to 10. With more matches nothing is deleted, and the message gives the count and up to 10 ids (`success: false`). A query that matches nothing deletes nothing. A query full-text search cannot run (`A`) deletes nothing and says so. A query with upper-case `AND`, `OR` or `NOT` is refused and deletes nothing: write them in lower case or use the entry id. The phrase is checked against the file itself, but the candidates come from the search index: after editing files by hand, run `rebuild-index`, or text the index does not know yet is not found. If a delete fails half-way, forget stops and the answer lists the files already gone (`Forgot 1 of 2, then could not delete …`) |
| `commit` | `{ message, type }` | Git commit with semantic type |
| `memoryStore` | `{ title, type, content, tags?, connections? }` | Store a knowledge entry |
| `memoryConnect` | `{ source_id, target_id, type, note? }` | Create bidirectional connection |
| `memoryTraverse` | `{ start_id, direction, types?, depth? }` | BFS traversal of the knowledge graph |

### Exported Types

All public types are available from the package root:

```typescript
import type {
  MemorySystem,       // Main interface returned by createMemorySystem()
  MemoryConfig,       // Configuration options
  Memory,             // A memory document (metadata + content + filePath)
  MemoryMetadata,     // YAML frontmatter fields (id, title, type, tags, ...)
  MemoryType,         // "core" | "semantic" | "episodic" | "procedural"
  Importance,         // "high" | "medium" | "low"
  CommitType,         // "semantic" | "episodic" | "procedural" | "consolidate" | "archive"
  SearchResult,       // Search hit with score and match type
  MemoryNoteInput,    // Input/output types for each tool method
  MemoryNoteOutput,
  MemorySearchInput,
  MemorySearchOutput,
  MemoryReadInput,
  MemoryReadOutput,
  MemoryUpdateInput,
  MemoryUpdateOutput,
  MemoryForgetInput,
  MemoryForgetOutput,
  MemoryCommitInput,
  MemoryCommitOutput,
  // Knowledge graph types
  KnowledgeType,      // "decision" | "incident" | "entity" | "pattern" | "workflow" | "note" | "session"
  ConnectionType,     // "related" | "builds_on" | "contradicts" | "part_of" | "supersedes"
  Connection,         // { target, type, note? }
  KnowledgeEntry,     // Knowledge node in the graph (id, title, type, tags, connections, ...)
  MemoryStoreInput,
  MemoryStoreOutput,
  MemoryConnectInput,
  MemoryConnectOutput,
  MemoryTraverseInput,
  MemoryTraverseOutput,
} from "agent-memory";
```

## Data Flow

```
  Agent Session
       │
       │  note("User prefers TS")           memoryStore({ title, type, content })
       ▼                                     ▼
  ┌───────────────────┐    write     ┌──────────────────┐
  │ Memory Store      │────────────▶ │ semantic/abc.md  │
  │ (CRUD)            │              │ (YAML + content) │
  └────────┬──────────┘              └────────┬─────────┘
           │                                  │
           │ memory object                    │ read on search
           ▼                                  ▼
  ┌───────────────────┐  embed  ┌───────────────────┐
  │ Embedding Engine  │────────▶│ Search Index      │
  │ (MiniLM-L12)      │  384d   │ (SQLite)          │
  └───────────────────┘ vector  │  ├ memories table │
                                │  ├ knowledge table│
                                │  ├ connections    │
                                │  ├ entry_tags     │
                                │  ├ FTS5 (text)    │
                                │  └ vec0 (vectors) │
                                └─────────┬─────────┘
                                          │
                                          │ hybrid search + graph traversal
                                          ▼
                                ┌───────────────────┐
                                │ RRF Merge         │
                                │ FTS + Vec + Time  │
                                └─────────┬─────────┘
                                          │
       ┌──────────────────────────────────┘
       │
       │  commit("capture preferences", "semantic")
       ▼
  ┌───────────────────┐
  │ Git Manager       │
  │ (isomorphic-git)  │
  │ [semantic] msg    │
  └───────────────────┘
```

## Commands

> **Never run the full test suite.** `bun test` without a path — and the `test`, `test:watch`
> and `test:coverage` scripts that wrap it — loads its own fp32 copy of the embedding model per
> store instance, accumulates >15 GB and gets OOM-killed. Run the per-module scripts below, or a
> single file, one at a time.

```bash
bun run test:memory         # Memory store + parser (25)
bun run test:search         # Search index (17)
bun run test:git            # Git manager (22)
bun run test:embedding      # Embedding engine (14)
bun run test:integration    # End-to-end flows (17)
bun run typecheck           # TypeScript strict mode
bun run lint                # Biome linter
bun run lint:fix            # Auto-fix lint issues
```

## Configuration

All settings flow through `MemoryConfig`:

```typescript
{
  baseDir: "<project root>/.agent-memory", // Found from the working directory (.git / package.json)
  sqlitePath: "<project root>/.agent-memory/.index/search.sqlite",
  embeddingModel: "Xenova/paraphrase-multilingual-MiniLM-L12-v2",
  embeddingDimensions: 384,
  hybridDefaults: {
    limit: 5,                           // Max results
    minScore: 0.1,                      // Minimum normalised score for searchHybrid (search() uses 0.3)
    weightFts: 0.4,                     // BM25 weight
    weightVector: 0.55,                 // Cosine similarity weight
    weightRecency: 0.05,                // Recency boost weight
    rrfK: 60,                           // RRF constant, capped at poolSize / 4
  },
  maxCoreTokens: 4000,                  // Budget for core memories
}
```

Override any setting via `createMemorySystem({ baseDir: "/custom/path" })`.

## Tech Stack

| Tool | Purpose |
|------|---------|
| [Bun](https://bun.sh) | Runtime, test runner, bundler |
| [bun:sqlite](https://bun.sh/docs/api/sqlite) | SQLite driver with native Float32Array support |
| [sqlite-vec](https://github.com/asg017/sqlite-vec) | Vector similarity search extension |
| [isomorphic-git](https://isomorphic-git.org) | Pure JS git implementation |
| [@huggingface/transformers](https://huggingface.co/docs/transformers.js) | Local ONNX model inference |
| [TypeScript 5](https://www.typescriptlang.org) | Strict mode |
| [Biome](https://biomejs.dev) | Linter + formatter |

## Platform Notes

**macOS**: Apple's system SQLite blocks loading extensions. The search module automatically loads Homebrew's SQLite:

```typescript
Database.setCustomSQLite("/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib");
```

Install it with `brew install sqlite` if not already present.

## Inspiration

This project was inspired by:

- **[OpenClaw](https://github.com/openclaw/openclaw)** — Personal AI assistant with multi-channel architecture and local-first design
- **[Obsidian](https://obsidian.md)** — Knowledge base built on local Markdown files with bidirectional linking

## Contributing

Contributions are welcome! See [CONTRIBUTING.md](CONTRIBUTING.md) for setup instructions and guidelines.

## License

[MIT](LICENSE) — Built by [fitznerIO GmbH](https://fitzner.io/)
