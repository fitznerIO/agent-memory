import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { createConsolidationAgent } from "./consolidation/agent.ts";
import type { ExistingEntry } from "./consolidation/types.ts";
import { createEmbeddingEngine } from "./embedding/engine.ts";
import type { EmbeddingEngine } from "./embedding/types.ts";
import { createMemoryApi } from "./extensions/facade.ts";
import { type LoadedExtension, loadExtensions } from "./extensions/loader.ts";
import {
  installExtension,
  listInstalledExtensions,
  uninstallExtension,
} from "./extensions/manager.ts";
import { AVAILABLE_EXTENSIONS } from "./extensions/registry.ts";
import type { Extension, ExtensionContext } from "./extensions/types.ts";
import { createGitManager } from "./git/manager.ts";
import type { GitManager } from "./git/types.ts";
import { createMemoryStore } from "./memory/store.ts";
import type { MemoryStore } from "./memory/types.ts";
import { createSearchIndex } from "./search/index.ts";
import type { SearchIndex } from "./search/types.ts";
import { parseMarkdown, serializeMarkdown } from "./shared/markdown.ts";
export type { MemoryConfig } from "./shared/config.ts";
export { findProjectRoot } from "./shared/config.ts";
import {
  getIdPrefix,
  getRegisteredKnowledgeTypes,
  isKnowledgeType,
} from "./shared/knowledge-types.ts";
import {
  getInverseType,
  getLastModified,
  knowledgeToMemoryType,
  knowledgeTypeDir,
  slugify,
} from "./shared/utils.ts";

import { type MemoryConfig, createDefaultConfig } from "./shared/config.ts";
import { FullTextQueryError } from "./shared/errors.ts";
export type {
  ArchiveCandidate,
  CommitType,
  Connection,
  ConnectionType,
  ConsolidationInput,
  ConsolidationOutput,
  DecayOutput,
  Importance,
  KnowledgeEntry,
  KnowledgeType,
  Memory,
  MemoryCommitInput,
  MemoryCommitOutput,
  MemoryConnectInput,
  MemoryConnectOutput,
  MemoryForgetInput,
  MemoryForgetOutput,
  MemoryMetadata,
  MemoryNoteInput,
  MemoryNoteOutput,
  MemoryReadInput,
  MemoryReadOutput,
  MemorySearchInput,
  MemorySearchOutput,
  MemoryStoreBatchOutput,
  MemoryStoreInput,
  MemoryStoreOutput,
  MemoryTraverseInput,
  MemoryTraverseOutput,
  MemoryType,
  MemoryUpdateInput,
  MemoryUpdateOutput,
  RebuildIndexOutput,
  SearchResult,
  StoreSource,
} from "./shared/types.ts";

// Public extension-authoring API: lets a consumer define an Extension (and its
// tool handlers, which use ctx.log / ctx.memory.search) in a fully typed way.
export type {
  Extension,
  ExtensionTool,
  ExtensionColumn,
  ExtensionSchema,
  ExtensionKnowledgeType,
  ExtensionContext,
  ExtensionDB,
  MemoryAPI,
  Logger,
  SearchFilters,
  MemorySearchHit,
} from "./extensions/types.ts";

import type {
  ArchiveCandidate,
  CommitType,
  Connection,
  ConnectionType,
  ConsolidationInput,
  ConsolidationOutput,
  DecayOutput,
  KnowledgeEntry,
  KnowledgeType,
  Memory,
  MemoryCommitInput,
  MemoryCommitOutput,
  MemoryConnectInput,
  MemoryConnectOutput,
  MemoryForgetInput,
  MemoryForgetOutput,
  MemoryNoteInput,
  MemoryNoteOutput,
  MemoryReadInput,
  MemoryReadOutput,
  MemorySearchInput,
  MemorySearchOutput,
  MemoryStoreBatchOutput,
  MemoryStoreInput,
  MemoryStoreOutput,
  MemoryTraverseInput,
  MemoryTraverseOutput,
  MemoryUpdateInput,
  MemoryUpdateOutput,
  RebuildIndexOutput,
  SearchResult,
  SessionState,
  StoreSource,
} from "./shared/types.ts";

/** Why an input cannot be stored, or null. Checked for every entry before a batch writes anything. */
function storeInputProblem(input: unknown): string | null {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return "must be an object with type, title and content";
  }
  const i = input as Record<string, unknown>;
  if (typeof i.title !== "string" || i.title.trim() === "") {
    return "title must be a non-empty string";
  }
  if (typeof i.content !== "string" || i.content.trim() === "") {
    return "content must be a non-empty string";
  }
  if (typeof i.type !== "string" || !isKnowledgeType(i.type)) {
    return `unknown type ${JSON.stringify(i.type)} (known: ${getRegisteredKnowledgeTypes().join(", ")})`;
  }
  if (
    i.tags !== undefined &&
    (!Array.isArray(i.tags) || i.tags.some((t) => typeof t !== "string"))
  ) {
    return "tags must be an array of strings";
  }
  if (i.connections !== undefined) {
    if (!Array.isArray(i.connections)) return "connections must be an array";
    for (const [n, connection] of i.connections.entries()) {
      const problem = connectionProblem(connection);
      if (problem) return `connection ${n}: ${problem}`;
    }
  }
  return null;
}

const CONNECTION_TYPES: readonly ConnectionType[] = [
  "related",
  "builds_on",
  "contradicts",
  "part_of",
  "supersedes",
];

/** Why a connection of a store input is malformed, or null. Whether its target exists is checked by the caller. */
function connectionProblem(connection: unknown): string | null {
  if (
    typeof connection !== "object" ||
    connection === null ||
    Array.isArray(connection)
  ) {
    return "must be an object with target and type";
  }
  const c = connection as Record<string, unknown>;
  if (typeof c.target !== "string" || c.target.trim() === "") {
    return "target must be a non-empty string";
  }
  if (c.type === undefined) {
    return `type is missing (known: ${CONNECTION_TYPES.join(", ")})`;
  }
  if (!CONNECTION_TYPES.includes(c.type as ConnectionType)) {
    return `unknown type ${JSON.stringify(c.type)} (known: ${CONNECTION_TYPES.join(", ")})`;
  }
  if (c.note !== undefined && typeof c.note !== "string") {
    return "note must be a string";
  }
  return null;
}

/** How many entries a batch embeds and writes before it reports progress. */
const STORE_BATCH_CHUNK = 16;

export interface MemorySystem {
  // v1 Tools API
  note(input: MemoryNoteInput): Promise<MemoryNoteOutput>;
  search(input: MemorySearchInput): Promise<MemorySearchOutput>;
  read(input: MemoryReadInput): Promise<MemoryReadOutput>;
  update(input: MemoryUpdateInput): Promise<MemoryUpdateOutput>;
  forget(input: MemoryForgetInput): Promise<MemoryForgetOutput>;
  commit(input: MemoryCommitInput): Promise<MemoryCommitOutput>;

  // v2-lite Tools API
  memoryStore(input: MemoryStoreInput): Promise<MemoryStoreOutput>;
  /**
   * Store many entries in one run: the model loads once and contents are embedded in batches.
   * Every input is validated before anything is written; an entry the store already holds (same
   * type, title and content) is skipped, so a broken run can be started again.
   */
  memoryStoreBatch(
    inputs: MemoryStoreInput[],
    options?: { onProgress?: (done: number, total: number) => void },
  ): Promise<MemoryStoreBatchOutput>;
  memoryConnect(input: MemoryConnectInput): Promise<MemoryConnectOutput>;
  memoryTraverse(input: MemoryTraverseInput): Promise<MemoryTraverseOutput>;

  // v2-lite: Index rebuild, Consolidation, Decay
  rebuildIndex(): Promise<RebuildIndexOutput>;
  consolidate(input?: ConsolidationInput): Promise<ConsolidationOutput>;
  getArchiveCandidates(options?: {
    maxAgeDays?: number;
    minAccessCount?: number;
  }): Promise<DecayOutput>;

  // Extension System (C3): read/write an `ext.<name>` frontmatter block on an
  // entry. Writes to the project store only (C6); does NOT re-index — ext.* is
  // not in the FTS/vector index, its structured copy lives in the <ext>_meta table.
  setExtensionData(
    id: string,
    name: string,
    data: Record<string, unknown>,
  ): Promise<void>;
  getExtensionData<T = unknown>(id: string, name: string): Promise<T | null>;

  /** Extensions loaded at start() (installed + available). Consumed by the CLI
   *  tool dispatch (Task 006). Empty before start() or when none are installed. */
  getLoadedExtensions(): LoadedExtension[];

  /** Install/uninstall an available extension by name (CLI, Task 006). The
   *  orchestrator builds the ExtensionContext (facade + project extensionDb). */
  installExtensionByName(name: string): Promise<void>;
  uninstallExtensionByName(name: string): Promise<void>;
  /** Available extensions and whether each is installed (CLI `extensions list`). */
  listExtensions(): Array<{
    name: string;
    version: string;
    description: string;
    installed: boolean;
  }>;
  /** Detailed status of one installed extension (CLI `extensions status <name>`):
   *  registry row (version, installed_at, table, row count) + tool names. */
  extensionStatus(name: string): {
    name: string;
    version: string;
    description: string | null;
    installed: boolean;
    installedAt?: string;
    table?: string;
    rowCount?: number;
    tools: string[];
  } | null;

  // Lifecycle
  start(): Promise<void>;
  stop(): Promise<void>;

  // Project store internals
  store: MemoryStore;
  searchIndex: SearchIndex;
  git: GitManager;
  embedding: EmbeddingEngine;
  config: MemoryConfig;

  // Global store internals (present when globalDir is configured)
  globalStore?: MemoryStore;
  globalSearchIndex?: SearchIndex;
  globalGit?: GitManager;
}

/**
 * Ensure the project's .gitignore contains the memory store directory.
 * Only acts when a project .git/ exists alongside the memory store.
 */
function ensureGitignore(memoryDir: string): void {
  const projectRoot = dirname(memoryDir);
  const projectGitDir = join(projectRoot, ".git");

  // Only manage .gitignore for project repos
  if (!existsSync(projectGitDir)) return;

  const gitignorePath = join(projectRoot, ".gitignore");
  const entry = basename(memoryDir);

  if (existsSync(gitignorePath)) {
    const content = readFileSync(gitignorePath, "utf-8");
    // Check if already ignored (exact line match)
    const lines = content.split("\n");
    if (
      lines.some((line) => line.trim() === entry || line.trim() === `${entry}/`)
    ) {
      return;
    }
    // Append
    const separator = content.endsWith("\n") ? "" : "\n";
    writeFileSync(
      gitignorePath,
      `${content}${separator}\n# Agent memory store\n${entry}/\n`,
    );
  } else {
    writeFileSync(gitignorePath, `# Agent memory store\n${entry}/\n`);
  }
}

function createModuleSet(
  config: MemoryConfig,
  overridePaths?: { baseDir: string; sqlitePath: string },
) {
  const baseDir = overridePaths?.baseDir ?? config.baseDir;
  const sqlitePath = overridePaths?.sqlitePath ?? config.sqlitePath;

  mkdirSync(baseDir, { recursive: true });
  mkdirSync(dirname(sqlitePath), { recursive: true });

  const moduleConfig = { ...config, baseDir, sqlitePath };
  return {
    store: createMemoryStore(moduleConfig),
    searchIndex: createSearchIndex(moduleConfig),
    git: createGitManager(moduleConfig),
    config: moduleConfig,
  };
}

/** Options for `createMemorySystem` beyond the config overrides. */
export interface CreateMemoryOptions {
  /** Consumer-defined extensions, registered alongside the built-in ones.
   *  A name collision with a built-in (or another external) extension throws. */
  extensions?: Extension[];
}

/**
 * Merge built-in and consumer-supplied extensions into one list. A duplicate
 * name throws, so a consumer can never silently shadow a built-in extension.
 */
/** Reject a --since/--until value that is not a real calendar day written as YYYY-MM-DD. */
function checkDay(field: "since" | "until", value: string | undefined): void {
  if (value === undefined) return;
  const ok =
    /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) &&
    new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;
  if (!ok) {
    throw new Error(
      `Invalid ${field}: ${value} (expected a date as YYYY-MM-DD)`,
    );
  }
}

/** The number in a sequential id (`dec-012` → 12); 0 when there is none. */
function idNumber(id: string): number {
  const m = /-(\d+)$/.exec(id);
  return m ? Number(m[1]) : 0;
}

/** Newest created first; the same day falls back to the higher id number. */
function byCreatedDesc(
  a: { createdAt: string; id: string },
  b: { createdAt: string; id: string },
): number {
  const day = b.createdAt.slice(0, 10).localeCompare(a.createdAt.slice(0, 10));
  if (day !== 0) return day;
  const time = b.createdAt.localeCompare(a.createdAt);
  return time !== 0 ? time : idNumber(b.id) - idNumber(a.id);
}

function mergeExtensions(
  builtin: Extension[],
  external: Extension[],
): Extension[] {
  const byName = new Map<string, Extension>(builtin.map((e) => [e.name, e]));
  for (const e of external) {
    if (byName.has(e.name)) {
      throw new Error(`Extension name already registered: "${e.name}"`);
    }
    byName.set(e.name, e);
  }
  return [...byName.values()];
}

const WORD_CHAR = "[\\p{L}\\p{M}\\p{N}_]";
const NON_WORD = "[^\\p{L}\\p{M}\\p{N}_]";

/** The most entries `forget --scope topic` deletes; with more it deletes nothing. */
const FORGET_TOPIC_MAX = 10;
/** How many ids a refusal lists before "and N more". */
const FORGET_LISTED_IDS = 10;

/**
 * A word for a command a message suggests, safe to paste into a POSIX shell: as is when it holds
 * only letters, digits, ".", "_" and "-", otherwise in single quotes. Built-in ids stay plain; an
 * extension may register an id prefix with any characters (";", spaces).
 */
function shellWord(word: string): string {
  return /^[A-Za-z0-9._-]+$/.test(word)
    ? word
    : `'${word.replaceAll("'", "'\\''")}'`;
}

/** The real path of a file (symlinks resolved), or its absolute path if it cannot be resolved. */
async function realFile(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    return resolve(path);
  }
}

/**
 * Digits of any script as ASCII: "١٣٠" and "１３０" become "130". Unicode encodes every set of
 * decimal digits as a run of ten code points with the values 0 to 9, and runs that touch are whole
 * runs, so a digit's value is its distance from the start of its stretch of digits, modulo ten.
 */
function asciiDigits(digits: string): string {
  return [...digits]
    .map((d) => {
      const cp = d.codePointAt(0) ?? 0;
      let start = cp;
      while (/\p{Nd}/u.test(String.fromCodePoint(start - 1))) start--;
      return String((cp - start) % 10);
    })
    .join("");
}

/**
 * Every id in `query` (NFC), normalised to the stored form. An id is a UUID or a registered id
 * prefix followed by digits. Between the parts may stand any non-word characters or nothing
 * ("note 130", "note #130", "dec/010", "DEC‑010", "dec010" → "note-130", "dec-010"; a UUID with
 * U+2011 or spaces between its groups) — the same separator class the phrase rule accepts. So no
 * spelling of an id reaches the phrase rule, where its words would match the entries citing it.
 * Digits of any script count ("note #١٣٠" → "note-130"). Anything else is text, "gpt-5" included.
 * `whole` is true when the query, stripped of surrounding punctuation, is exactly one id.
 */
function findIdTokens(query: string): { ids: string[]; whole: boolean } {
  const prefixes = getRegisteredKnowledgeTypes()
    .map((t) => getIdPrefix(t))
    .sort((a, b) => b.length - a.length)
    .map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const sep = `${NON_WORD}*`;
  const uuid = [8, 4, 4, 4, 12].map((n) => `([0-9a-f]{${n}})`).join(sep);
  // The UUID comes first: "dec01234-…" is a UUID, not the id "dec-01234" followed by more text.
  const token = new RegExp(
    `(?<!${WORD_CHAR})(?:${uuid}|(${prefixes.join("|")})${sep}(\\p{Nd}+))(?!${WORD_CHAR})`,
    "giu",
  );
  const matches = [...query.matchAll(token)];
  const ids = matches.map((m) =>
    m[1]
      ? m.slice(1, 6).join("-").toLowerCase()
      : `${(m[6] ?? "").toLowerCase()}-${asciiDigits(m[7] ?? "")}`,
  );
  const core = query
    .trim()
    .replace(new RegExp(`^${NON_WORD}+|${NON_WORD}+$`, "gu"), "");
  return { ids, whole: matches.length === 1 && matches[0]?.[0] === core };
}

/**
 * The phrase `forget` requires, as a regex over NFC-normalised lowercase text, or null for a query
 * without words: the query's words, in order, as whole words, with only non-word characters
 * between them ("variant a" does not match "variant alpha", "rat" does not match "rater").
 * Combining marks count as part of a word, so a decomposed "Ä" is not "a" plus a boundary.
 */
function forgetPhrase(query: string): RegExp | null {
  const words = query
    .normalize("NFC")
    .toLowerCase()
    .split(new RegExp(`${NON_WORD}+`, "u"))
    .filter((w) => w.length > 0);
  if (words.length === 0) return null;
  return new RegExp(
    `(?<!${WORD_CHAR})${words.join(`${NON_WORD}+`)}(?!${WORD_CHAR})`,
    "u",
  );
}

export function createMemorySystem(
  overrides?: Partial<MemoryConfig>,
  opts?: CreateMemoryOptions,
): MemorySystem {
  const config = { ...createDefaultConfig(), ...overrides };

  // Built-in + consumer extensions, merged once. Every access site below uses
  // this closure-local list instead of AVAILABLE_EXTENSIONS directly.
  const available = mergeExtensions(
    AVAILABLE_EXTENSIONS,
    opts?.extensions ?? [],
  );

  // Create project store modules
  const project = createModuleSet(config);
  const embedding = createEmbeddingEngine(config);

  // Create global store modules if configured
  const global = config.globalDir
    ? createModuleSet(config, {
        baseDir: config.globalDir,
        sqlitePath:
          config.globalSqlitePath ??
          join(config.globalDir, ".index", "search.sqlite"),
      })
    : undefined;

  let session: SessionState | null = null;
  let loadedExtensions: LoadedExtension[] = [];

  /** Index a memory with its vector. Pass `vector` when it is already computed (batch import). */
  async function indexMemoryWithEmbedding(
    memory: Memory,
    searchIndex: SearchIndex,
    vector?: Float32Array,
  ): Promise<Float32Array> {
    const embedded = vector ?? (await embedding.embed(memory.content)).vector;
    const memoryWithEmbedding = Object.assign({}, memory, {
      embedding: embedded,
    });
    await searchIndex.index(memoryWithEmbedding);
    return embedded;
  }

  /**
   * Discover similar entries via FTS + vector search, deduplicate, rank, and
   * return top candidates. Used by memoryStore() and update() for connection
   * discovery suggestions.
   */
  async function findSimilarEntries(
    searchQuery: string,
    content: string,
    excludeId: string,
    limit = 5,
    contentVector?: Float32Array,
  ): Promise<Array<{ id: string; title: string; relevance: number }>> {
    // store() has just embedded the same text for the index; reuse it instead of a second model run.
    const queryEmbed = {
      vector: contentVector ?? (await embedding.embed(content)).vector,
    };

    let ftsResults: SearchResult[] = [];
    try {
      ftsResults = await project.searchIndex.searchText(searchQuery, limit);
    } catch {
      // FTS can fail on special characters in the query
    }

    const vecResults = await project.searchIndex.searchVector(
      queryEmbed.vector,
      limit,
    );

    // Merge: FTS scores weighted at 0.5, vector scores at 1.0
    const candidates = new Map<
      string,
      { id: string; title: string; relevance: number }
    >();

    for (const r of ftsResults) {
      const id = r.memory.metadata.id;
      if (id === excludeId) continue;
      const score = r.score * 0.5;
      const existing = candidates.get(id);
      if (!existing || existing.relevance < score) {
        candidates.set(id, {
          id,
          title: r.memory.metadata.title,
          relevance: score,
        });
      }
    }

    for (const r of vecResults) {
      const id = r.memory.metadata.id;
      if (id === excludeId) continue;
      const existing = candidates.get(id);
      if (!existing || existing.relevance < r.score) {
        candidates.set(id, {
          id,
          title: r.memory.metadata.title,
          relevance: r.score,
        });
      }
    }

    // Rounded only for output: sixteen digits of a similarity score read as noise to the caller.
    return [...candidates.values()]
      .sort((a, b) => b.relevance - a.relevance)
      .slice(0, limit)
      .map((c) => ({ ...c, relevance: Math.round(c.relevance * 1000) / 1000 }));
  }

  /**
   * A file read from disk as the memory the index expects. Entries written by store() carry the
   * knowledge-graph frontmatter (`type: decision`, `created`/`updated` as dates), not the v1 fields
   * the memories table needs; indexing them raw failed on `memories.created_at` (#14). Used by
   * rebuildIndex() and update(). Files with a v1 type are returned unchanged.
   */
  function normalizeForIndex(
    memory: Memory,
    knowledgeTypes: Set<string>,
  ): { memory: Memory; knowledgeType: string | null } {
    const rawFm = memory.metadata as unknown as Record<string, unknown>;
    const rawType = rawFm.type as string;
    if (!knowledgeTypes.has(rawType)) return { memory, knowledgeType: null };
    const createdTs = rawFm.created
      ? new Date(String(rawFm.created)).getTime()
      : Date.now();
    const updatedTs = rawFm.updated
      ? new Date(String(rawFm.updated)).getTime()
      : createdTs;
    return {
      knowledgeType: rawType,
      memory: {
        metadata: {
          id: (rawFm.id as string) ?? memory.metadata.id,
          title: (rawFm.title as string) ?? memory.metadata.title ?? "Untitled",
          type: knowledgeToMemoryType(
            rawType as KnowledgeType,
          ) as Memory["metadata"]["type"],
          tags: Array.isArray(rawFm.tags)
            ? (rawFm.tags as string[]).map((t) => String(t).toLowerCase())
            : [],
          importance: "medium",
          createdAt: createdTs,
          updatedAt: updatedTs,
          lastAccessedAt: updatedTs,
          source: "memory-store",
        },
        content: memory.content,
        filePath: memory.filePath,
      },
    };
  }

  /**
   * Write one knowledge entry: next sequential id, markdown file, knowledge + tag + memory index,
   * initial connections. Shared by memoryStore() and memoryStoreBatch() so both produce the same
   * entry. `precomputedVector` skips the model run when the caller embedded the content already.
   */
  async function writeKnowledgeEntry(
    input: MemoryStoreInput,
    precomputedVector?: Float32Array,
  ): Promise<{ id: string; relFilePath: string; vector: Float32Array }> {
    const now = new Date();
    const isoNow = now.toISOString();

    // Generate sequential ID
    const id = await project.searchIndex.getNextSequentialId(input.type);
    const slug = slugify(input.title);
    const typeDir = knowledgeTypeDir(input.type);
    const fileName = `${id}-${slug}.md`;
    const relFilePath = join(typeDir, fileName);
    const absFilePath = join(config.baseDir, relFilePath);

    // Normalize tags to lowercase
    const tags = (input.tags ?? []).map((t) => t.toLowerCase());

    // Build connections for frontmatter
    const connections = (input.connections ?? []).map((c) => ({
      target: c.target,
      type: c.type,
      note: c.note,
    }));

    // Build frontmatter
    const frontmatter: Record<string, unknown> = {
      id,
      title: input.title,
      type: input.type,
      tags,
      created: isoNow.slice(0, 10),
      updated: isoNow.slice(0, 10),
      connections,
    };

    // Ensure directory exists
    const dir = dirname(absFilePath);
    mkdirSync(dir, { recursive: true });

    const serialized = serializeMarkdown({
      frontmatter,
      body: input.content,
    });
    writeFileSync(absFilePath, serialized);

    // Index in knowledge table
    await project.searchIndex.indexKnowledge({
      id,
      title: input.title,
      type: input.type,
      filePath: relFilePath,
      createdAt: isoNow,
      updatedAt: isoNow,
      accessCount: 0,
      tags,
    });

    // Insert tags
    if (tags.length > 0) {
      await project.searchIndex.insertTags(id, tags);
    }

    // Also index in v1 memories table for search compatibility
    const memoryObj: Memory = {
      metadata: {
        id,
        title: input.title,
        type: knowledgeToMemoryType(input.type) as Memory["metadata"]["type"],
        tags,
        importance: "medium",
        createdAt: now.getTime(),
        updatedAt: now.getTime(),
        lastAccessedAt: now.getTime(),
        source: "memory-store",
      },
      content: input.content,
      filePath: relFilePath,
    };
    const vector = await indexMemoryWithEmbedding(
      memoryObj,
      project.searchIndex,
      precomputedVector,
    );

    // Handle initial connections if provided
    for (const conn of input.connections ?? []) {
      const inverseType = getInverseType(conn.type);
      // Insert forward connection
      await project.searchIndex.insertConnection(
        id,
        conn.target,
        conn.type,
        conn.note,
      );
      // Insert inverse connection
      await project.searchIndex.insertConnection(
        conn.target,
        id,
        inverseType,
        conn.note,
      );
      // Update target file's frontmatter with inverse connection
      await updateFrontmatterConnections(
        conn.target,
        id,
        inverseType,
        conn.note,
      );
    }

    return { id, relFilePath, vector };
  }

  /**
   * Update a knowledge file's frontmatter to add a connection.
   * Looks up the file path from the knowledge table.
   */
  async function updateFrontmatterConnections(
    entryId: string,
    targetId: string,
    connType: string,
    note?: string,
  ): Promise<void> {
    const entry = await project.searchIndex.getKnowledgeById(entryId);
    if (!entry) return;

    const absPath = join(config.baseDir, entry.filePath);
    try {
      const file = Bun.file(absPath);
      if (!(await file.exists())) return;

      const raw = await file.text();
      const doc = parseMarkdown(raw);

      // Get existing connections or initialize
      const connections =
        (doc.frontmatter.connections as Array<Record<string, unknown>>) ?? [];

      // Check if connection already exists
      const exists = connections.some(
        (c) => c.target === targetId && c.type === connType,
      );

      if (!exists) {
        const newConn: Record<string, unknown> = {
          target: targetId,
          type: connType,
        };
        if (note) newConn.note = note;
        connections.push(newConn);
        doc.frontmatter.connections = connections;
        doc.frontmatter.updated = new Date().toISOString().slice(0, 10);

        const serialized = serializeMarkdown(doc);
        writeFileSync(absPath, serialized);
      }
    } catch (err) {
      // Best-effort: file may not exist yet (e.g. during migration)
      if (process.env.DEBUG) {
        console.warn(
          `[agent-memory] Failed to update frontmatter for ${entryId}:`,
          err,
        );
      }
    }
  }

  /**
   * Merge project and global search results.
   * Exact matches first (see searchHybrid), then by score; project results are preferred at
   * equal scores.
   */
  function mergeSearchResults(
    projectResults: SearchResult[],
    globalResults: SearchResult[],
    limit: number,
  ): SearchResult[] {
    const globalTagged = globalResults.map((r) => ({
      ...r,
      storeSource: "global" as const,
    }));

    const merged = [...projectResults, ...globalTagged];

    // Deduplicate by memory ID, preferring project store
    const seen = new Set<string>();
    const deduped: SearchResult[] = [];
    for (const r of merged) {
      const id = r.memory.metadata.id;
      if (!seen.has(id)) {
        seen.add(id);
        deduped.push(r);
      }
    }

    // Exact matches first, then score descending (project wins ties due to stable sort +
    // appearing first). By score alone, a global entry without the word would slip back in
    // front of a project entry that has it — each store normalises its own scores.
    deduped.sort(
      (a, b) =>
        Number(b.exactMatch === true) - Number(a.exactMatch === true) ||
        b.score - a.score,
    );
    return deduped.slice(0, limit);
  }

  const system: MemorySystem = {
    store: project.store,
    searchIndex: project.searchIndex,
    git: project.git,
    embedding,
    config,
    globalStore: global?.store,
    globalSearchIndex: global?.searchIndex,
    globalGit: global?.git,

    async note(input: MemoryNoteInput): Promise<MemoryNoteOutput> {
      const timestamp = Date.now();

      // Create a real memory file in the store
      const title =
        input.content.length <= 60
          ? input.content
          : `${input.content.slice(0, 57)}...`;
      const tags = (input.tags ?? []).map((t) => t.toLowerCase());
      const memory = await project.store.create({
        metadata: {
          title,
          type: input.type,
          tags,
          importance: input.importance,
          source: "agent-session",
        },
        content: input.content,
        filePath: "",
      });

      // Index for search
      await indexMemoryWithEmbedding(memory, project.searchIndex);

      // Track in session state
      if (session) {
        session.notes.push({
          noteId: memory.metadata.id,
          content: input.content,
          type: input.type,
          importance: input.importance,
          timestamp,
          tags,
        });
      }

      return {
        success: true,
        noteId: memory.metadata.id,
        message: `Note saved: ${input.content.slice(0, 50)}${input.content.length > 50 ? "..." : ""}`,
      };
    },

    async search(input: MemorySearchInput): Promise<MemorySearchOutput> {
      const query = input.query?.trim() ? input.query : undefined;
      const types = (input.types ?? []).map((t) => t.trim()).filter(Boolean);
      for (const t of types) {
        if (!isKnowledgeType(t)) {
          throw new Error(
            `Unknown type: ${t} (known: ${getRegisteredKnowledgeTypes().join(", ")})`,
          );
        }
      }
      checkDay("since", input.since);
      checkDay("until", input.until);
      const hasTags = (input.tags ?? []).length > 0;
      const byKnowledge =
        types.length > 0 ||
        input.since !== undefined ||
        input.until !== undefined;
      if (!query && !byKnowledge && !hasTags && !input.connected_to) {
        throw new Error(
          "search needs a query or at least one filter (query, types, tags, since, until, connected_to)",
        );
      }
      const sort = input.sort ?? (query ? "score" : "date");

      // Knowledge entries of both stores: the type and date filters and the date sort read them.
      const entries: Array<KnowledgeEntry & { storeSource: StoreSource }> = [];
      if (byKnowledge || sort === "date" || !query) {
        for (const e of await project.searchIndex.getAllKnowledgeEntries()) {
          entries.push({ ...e, storeSource: "project" });
        }
        if (global) {
          for (const e of await global.searchIndex.getAllKnowledgeEntries()) {
            entries.push({ ...e, storeSource: "global" });
          }
        }
      }

      // Build filter sets; an entry must pass each one that is set. Both stores number their ids
      // on their own (dec-001 can be in each), so the sets hold store + id, never a bare id.
      const keyOf = (store: StoreSource, id: string) => `${store}:${id}`;
      // Index des Stores, aus dem ein Treffer stammt: Zugriffe zählen dort, nicht im Projekt-Store.
      const indexOf = (store: StoreSource) =>
        store === "global" && global ? global.searchIndex : project.searchIndex;
      const filters: Set<string>[] = [];
      if (hasTags) {
        const tags = input.tags as string[];
        const keys = (await project.searchIndex.getEntriesByTags(tags)).map(
          (id) => keyOf("project", id),
        );
        if (global) {
          for (const id of await global.searchIndex.getEntriesByTags(tags)) {
            keys.push(keyOf("global", id));
          }
        }
        filters.push(new Set(keys));
      }
      if (input.connected_to) {
        // Connections live in the project store only.
        const ids = await project.searchIndex.getConnectedEntryIds(
          input.connected_to,
        );
        filters.push(new Set(ids.map((id) => keyOf("project", id))));
      }
      if (byKnowledge) {
        filters.push(
          new Set(
            entries
              .filter((e) => {
                const day = e.createdAt.slice(0, 10);
                return (
                  (types.length === 0 || types.includes(e.type)) &&
                  (input.since === undefined || day >= input.since) &&
                  (input.until === undefined || day <= input.until)
                );
              })
              .map((e) => keyOf(e.storeSource, e.id)),
          ),
        );
      }
      const allowKeys =
        filters.length === 0
          ? undefined
          : new Set(
              [...(filters[0] as Set<string>)].filter((key) =>
                filters.every((set) => set.has(key)),
              ),
            );
      // The search index of each store gets the bare ids of its own entries only.
      const allowIdsOf = (store: StoreSource) =>
        allowKeys === undefined
          ? undefined
          : new Set(
              [...allowKeys]
                .filter((key) => key.startsWith(`${store}:`))
                .map((key) => key.slice(store.length + 1)),
            );

      // Only filters, no query: list the matching entries, newest first.
      if (!query) {
        const limit = input.limit ?? 10;
        const matches = entries
          .filter((e) => allowKeys?.has(keyOf(e.storeSource, e.id)))
          .sort(byCreatedDesc);
        const page = await Promise.all(
          matches.slice(0, limit).map(async (e) => {
            const store =
              e.storeSource === "global" && global
                ? global.store
                : project.store;
            let content = "";
            try {
              content = (await store.readByPath(e.filePath)).content;
            } catch {
              // The index knows an entry whose file is gone; list it without text.
            }
            return {
              content,
              source: e.filePath,
              score: 0,
              exactMatch: false,
              type: knowledgeToMemoryType(e.type),
              knowledgeType: e.type,
              created: e.createdAt.slice(0, 10),
              lastAccessed: e.lastAccessed ?? e.updatedAt,
              storeSource: e.storeSource,
              id: e.id,
              title: e.title,
              tags: e.tags,
              connections: e.connections,
            };
          }),
        );
        // Same access tracking as a search with a query (#11 is undecided; unchanged here).
        for (const r of page) {
          try {
            await indexOf(r.storeSource).updateAccessTracking(r.id);
          } catch {
            // Best-effort
          }
        }
        return { results: page, totalFound: matches.length };
      }

      const queryEmbedding = await embedding.embed(query);
      const limit = input.limit ?? 5;

      // A filtered search keeps its larger pool (limit * 5 → limit * 15 per channel), so its
      // entries keep the scores they always had.
      // --sort date orders the best limit × 5 hits by date. A larger pool is no fix: the vector
      // channel returns nearly every entry, and the newest entries of the store would win
      // whatever the query (README states the bound).
      const fetchLimit = allowKeys || sort === "date" ? limit * 5 : limit;
      const hybridOptions = {
        limit: fetchLimit,
        minScore: input.minScore ?? 0.3,
      };

      // Search project store
      const projectResults = await project.searchIndex.searchHybrid(
        query,
        queryEmbedding.vector,
        { ...hybridOptions, allowIds: allowIdsOf("project") },
      );

      // Search global store if available
      let rawResults: SearchResult[];
      if (global) {
        const globalResults = await global.searchIndex.searchHybrid(
          query,
          queryEmbedding.vector,
          { ...hybridOptions, allowIds: allowIdsOf("global") },
        );
        rawResults = mergeSearchResults(
          projectResults,
          globalResults,
          fetchLimit,
        );
      } else {
        rawResults = projectResults;
      }

      // --sort date: the same hits, newest created first. Sorted before the limit cuts, or the
      // newest hit can be cut off for an older one with a better score.
      if (sort === "date") {
        const createdOf = new Map(
          entries.map((e) => [keyOf(e.storeSource, e.id), e.createdAt]),
        );
        const createdAt = (r: SearchResult) =>
          createdOf.get(keyOf(r.storeSource, r.memory.metadata.id)) ?? "";
        rawResults = [...rawResults].sort((a, b) =>
          byCreatedDesc(
            { createdAt: createdAt(a), id: a.memory.metadata.id },
            { createdAt: createdAt(b), id: b.memory.metadata.id },
          ),
        );
      }

      const finalResults = rawResults.slice(0, limit);

      // Enrich results with v2-lite metadata, from the store the hit came from: the other store
      // may hold a different entry under the same id.
      const enrichedResults = await Promise.all(
        finalResults.map(async (r) => {
          const id = r.memory.metadata.id;
          const index =
            r.storeSource === "global" && global
              ? global.searchIndex
              : project.searchIndex;
          const knowledgeEntry = await index.getKnowledgeById(id);

          return {
            content: r.memory.content,
            source: r.memory.filePath,
            score: r.score,
            exactMatch: r.exactMatch === true,
            type: r.memory.metadata.type,
            lastAccessed: new Date(
              r.memory.metadata.lastAccessedAt,
            ).toISOString(),
            storeSource: r.storeSource,
            knowledgeType: knowledgeEntry?.type,
            created: knowledgeEntry?.createdAt.slice(0, 10),
            // v2-lite enrichment (only if entry exists in knowledge table)
            id: knowledgeEntry?.id ?? id,
            title: knowledgeEntry?.title ?? r.memory.metadata.title,
            tags: knowledgeEntry?.tags,
            connections: knowledgeEntry?.connections,
          };
        }),
      );

      // Access tracking: update last_accessed and access_count for returned results
      for (const r of enrichedResults) {
        if (r.id) {
          try {
            await indexOf(r.storeSource).updateAccessTracking(r.id);
          } catch {
            // Best-effort
          }
        }
      }

      return {
        results: enrichedResults,
        totalFound: enrichedResults.length,
      };
    },

    async read(input: MemoryReadInput): Promise<MemoryReadOutput> {
      let memory: Memory;
      let fromIndex = project.searchIndex;
      try {
        memory = await project.store.readByPath(input.path);
      } catch {
        // Fall back to global store if available
        if (!global) throw new Error(`Memory not found: ${input.path}`);
        memory = await global.store.readByPath(input.path);
        fromIndex = global.searchIndex;
      }

      // Access tracking: update last_accessed and access_count, im Store der gelesenen Datei
      // (die globale dec-001 ist nicht die Projekt-dec-001).
      const memId = memory.metadata.id;
      try {
        await fromIndex.updateAccessTracking(memId);
      } catch {
        // Best-effort: entry may not exist in knowledge table
      }

      const lastModified = getLastModified(
        memory.metadata as unknown as Record<string, unknown>,
      );

      return {
        content: memory.content,
        lastModified,
        wordCount: memory.content.split(/\s+/).filter(Boolean).length,
      };
    },

    async update(input: MemoryUpdateInput): Promise<MemoryUpdateOutput> {
      const current = await project.store.readByPath(input.path);
      const oldContent = current.content;

      // "append" keeps the existing body — the whole point of the mode. Separated by a blank line
      // so the result stays valid markdown; an empty existing body means there is nothing to
      // separate from.
      const nextContent =
        input.mode === "append" && oldContent.trim().length > 0
          ? `${oldContent.trimEnd()}\n\n${input.content}`
          : input.content;

      const updated = await project.store.update(
        current.metadata.id,
        nextContent,
      );

      let indexed = false;
      try {
        const { memory: forIndex, knowledgeType } = normalizeForIndex(
          updated,
          new Set(getRegisteredKnowledgeTypes()),
        );
        if (knowledgeType) {
          // The entry was just changed, whatever its frontmatter date says.
          forIndex.metadata.updatedAt = Date.now();
        }
        await indexMemoryWithEmbedding(forIndex, project.searchIndex);
        indexed = true;
      } catch (error) {
        // The file is written; only the index lags. Say so instead of failing silently (#14).
        console.error(
          `[agent-memory] updated ${input.path} but could not re-index it (${(error as Error).message}); run rebuild-index`,
        );
      }

      // Both numbers describe what was WRITTEN, not what was passed in — with mode "append" those
      // differ, and reporting the input length made a growing file look like a shrinking one.
      const diff = `Updated: ${input.reason}. Previous length: ${oldContent.length}, new length: ${nextContent.length}`;

      // v2-lite: Connection discovery on significant change (>20% content diff)
      const lengthRatio =
        oldContent.length > 0
          ? Math.abs(nextContent.length - oldContent.length) / oldContent.length
          : 1;

      let suggestedConnections:
        | MemoryUpdateOutput["suggested_connections"]
        | undefined;

      if (lengthRatio > 0.2 && indexed) {
        try {
          suggestedConnections = await findSimilarEntries(
            input.content.slice(0, 200),
            input.content,
            current.metadata.id,
          );
        } catch {
          // Discovery is best-effort
        }
      }

      return {
        success: true,
        diff,
        indexed,
        suggested_connections: suggestedConnections,
      };
    },

    async forget(input: MemoryForgetInput): Promise<MemoryForgetOutput> {
      if (!input.confirm) {
        return {
          success: false,
          forgotten: [],
          message:
            "Confirm required: set confirm=true to proceed with deletion.",
        };
      }

      let targets: Memory[];

      // A query that contains an id is never treated as text. As text, "dec-010", "note 130" or
      // "inc-007, inc-008" matched exactly the entries that cite those ids, and those were deleted
      // while the entry meant stayed. Exactly one id — case, any separator between its parts, and
      // punctuation around it such as [[…]] or "." ignored — is looked up as that id; if no entry
      // has it, nothing is deleted. Several ids, or an id inside a sentence, are refused.
      const { ids, whole } = findIdTokens(input.query.normalize("NFC"));
      if (ids.length > 0 && !whole) {
        return {
          success: false,
          forgotten: [],
          message: `The query contains entry ids (${ids.join(", ")}). Nothing was forgotten: forget one id at a time, e.g. --query ${shellWord(ids[0] as string)}`,
        };
      }
      const queryId = ids[0];
      if (queryId) {
        // Every file whose frontmatter has the id, not the first one a directory listing returns:
        // with two files sharing an id, that deleted whichever came first. Picking one is a choice
        // forget does not make.
        const paths = await project.store.findPathsById(queryId);
        if (paths.length === 0) {
          return {
            success: true,
            forgotten: [],
            message: `No entry in the project store has the id "${queryId}". Nothing was forgotten.`,
          };
        }
        if (paths.length > 1) {
          return {
            success: false,
            forgotten: [],
            message: `${paths.length} files have the id "${queryId}": ${paths.join(", ")}. Nothing was forgotten: fix the duplicate ids first.`,
          };
        }
        const target = await project.store.readByPath(paths[0] as string);
        // search lists hits of both stores, and each store numbers its ids on its own. If the
        // global store has this id too, the id the caller saw may be the global entry, and forget
        // (project store only) would delete a different one. Picking one is not forget's call.
        if (global && config.globalDir) {
          // One folder can serve as both stores (the CLI run where the project root resolves to
          // the global default). A global match that is the very same file is no conflict.
          const projectFile = await realFile(
            join(config.baseDir, paths[0] as string),
          );
          // Konflikte nach realem Pfad: Datei-Scan UND globaler Suchindex. Der Scan allein fiel
          // "offen" aus — eine unlesbare, kaputte oder umbenannte globale Datei ergab keinen Treffer,
          // obwohl search den Eintrag aus dem Index weiter zeigt, und forget löschte den Projekteintrag.
          const conflicts = new Map<string, { path: string; title?: string }>();
          for (const path of await global.store.findPathsById(queryId)) {
            const real = await realFile(join(config.globalDir, path));
            if (real !== projectFile && !conflicts.has(real)) {
              conflicts.set(real, { path });
            }
          }
          const indexed = await global.searchIndex.getKnowledgeById(queryId);
          if (indexed) {
            const real = await realFile(
              join(config.globalDir, indexed.filePath),
            );
            const known = conflicts.get(real);
            if (known) known.title = indexed.title;
            else if (real !== projectFile) {
              conflicts.set(real, {
                path: indexed.filePath,
                title: indexed.title,
              });
            }
          }
          if (conflicts.size > 0) {
            const globalTitles = await Promise.all(
              [...conflicts.values()].map(async ({ path, title }) => {
                try {
                  return (
                    (await global.store.readByPath(path)).metadata.title ||
                    title ||
                    path
                  );
                } catch {
                  return title || path;
                }
              }),
            );
            const title = target.metadata.title || (paths[0] as string);
            // The way out names the id, not the title: a title is free text and may itself be an
            // id ("dec-002") or contain one, and forget treats such a query as an id or refuses it.
            // The command ends the message without a period: copied along, "--no-global." is an
            // unknown flag the CLI ignores, and the same refusal comes back.
            return {
              success: false,
              forgotten: [],
              message: `The id "${queryId}" is in the project store ("${title}") and in the global store (${[...new Set(globalTitles)].map((t) => `"${t}"`).join(", ")}). forget deletes in the project store only, and a search hit with this id may be the global entry. Nothing was forgotten. To delete the project entry, forget the id with the global store switched off: --query ${shellWord(queryId)} --no-global`,
            };
          }
        }
        targets = [target];
      } else {
        // Otherwise only entries that contain the query as a phrase are deleted. The hybrid score
        // cannot decide that: it is min-max normalised per call, so the best candidate always
        // scores exactly 1.0, even for a query that matches nothing (#8).
        //
        // The full-text index finds the candidates, but it is deliberately fuzzy: it expands
        // words by stems and German prefixes ("Vertrages" finds "Betrages"), drops one-letter
        // words ("variant A" searches "variant") and reads a bare OR as an operator. Fine for a
        // search, not for a delete. So the entry's title or text must contain the query's words
        // literally, as whole words, in order, with only spaces or punctuation between them,
        // case-insensitive. The candidate list is not capped: the count below must be exact, and
        // with a cap many near-misses ranked first could push a real phrase match out.
        // Upper-case AND, OR and NOT read as operators to a person too ("bread AND butter" is
        // two conditions, not a phrase). The search treats them as words since #32; forget keeps
        // refusing them, as before (#23): a delete must not guess which reading was meant.
        // Die Meldung nennt die Regel: die Suche führt die Anfrage seit #32 ja aus.
        if (
          /(^|[^\p{L}\p{N}_])(AND|OR|NOT)($|[^\p{L}\p{N}_])/u.test(input.query)
        ) {
          return {
            success: false,
            forgotten: [],
            message: `Upper-case AND, OR and NOT are ambiguous in a delete, so nothing was forgotten for "${input.query}". Write them in lower case or use the entry id.`,
          };
        }
        const phrase = forgetPhrase(input.query);
        let candidates: SearchResult[] = [];
        if (phrase) {
          try {
            candidates = await project.searchIndex.searchText(
              input.query,
              Number.MAX_SAFE_INTEGER,
              { strict: true },
            );
          } catch (error) {
            if (!(error instanceof FullTextQueryError)) throw error;
            // "A" is dropped by the sanitiser (upper-case AND/OR/NOT are refused above).
            // Nothing was searched, so "No entry contains" would not be true (#23).
            return {
              success: false,
              forgotten: [],
              message: `Full-text search could not run "${input.query}", so nothing was forgotten. Try the entry id.`,
            };
          }
        }
        // The phrase is checked against the file that would be deleted, not the index: a file
        // edited by hand keeps its old text in the index until rebuild-index, and forget must never
        // delete a file that no longer contains the query. A file that is gone or cannot be read is
        // skipped. (An entry whose new text the stale index does not know is missed.)
        const matches: SearchResult[] = [];
        // Candidates whose file no longer has the text the index holds: edited by hand since the
        // last index write. forget reads the files anyway, so it can say so (#25).
        let outdated = 0;
        for (const r of candidates) {
          const file = await project.store
            .readByPath(r.memory.filePath)
            .catch(() => null);
          if (!file || file.metadata.id !== r.memory.metadata.id) continue;
          if (file.content.trim() !== r.memory.content.trim()) outdated++;
          // A title may be missing or not a string ("title: 2026").
          const title = String(file.metadata.title ?? "");
          if (
            phrase?.test(title.normalize("NFC").toLowerCase()) ||
            phrase?.test(file.content.normalize("NFC").toLowerCase())
          ) {
            matches.push({ ...r, memory: file });
          }
        }
        const staleNote =
          outdated === 0
            ? ""
            : ` ${outdated} ${outdated === 1 ? "entry has" : "entries have"} an outdated search index (edited since it was indexed), so the result may be incomplete; run rebuild-index.`;
        if (matches.length === 0) {
          return {
            success: true,
            forgotten: [],
            message: `No entry in the project store contains "${input.query}". Nothing was forgotten.${staleNote}`,
          };
        }

        // forget never deletes an arbitrary selection: either the set is clear — one match for
        // scope entry, at most ten for scope topic — or nothing is deleted and the message says
        // what was found. Picking the "best" of several, or ten of 86, was a guess.
        const most = input.scope === "entry" ? 1 : FORGET_TOPIC_MAX;
        if (matches.length > most) {
          const shown = matches
            .slice(0, FORGET_LISTED_IDS)
            .map((r) => r.memory.metadata.id)
            .join(", ");
          const more =
            matches.length > FORGET_LISTED_IDS
              ? ` and ${matches.length - FORGET_LISTED_IDS} more`
              : "";
          const found = `${matches.length} entries contain "${input.query}": ${shown}${more}.`;
          return {
            success: false,
            forgotten: [],
            message:
              (input.scope === "topic"
                ? `${found} Nothing was forgotten: --scope topic forgets at most ${FORGET_TOPIC_MAX} entries. Forget one id, or narrow the query.`
                : matches.length > FORGET_TOPIC_MAX
                  ? `${found} Nothing was forgotten: forget one id, or narrow the query.`
                  : `${found} Nothing was forgotten: forget one id, or use --scope topic.`) +
              staleNote,
          };
        }
        targets = matches.map((r) => r.memory);
      }

      // Delete exactly the file that was checked, not "the" file with its id: with two files
      // sharing an id, a lookup by id deleted whichever a directory listing returned first. If a
      // step fails, stop and say which files are already gone.
      const forgotten: string[] = [];
      const failed = (what: string) => ({
        success: false,
        forgotten,
        message: `Forgot ${forgotten.length} of ${targets.length}, then ${what}. Nothing else was deleted.`,
      });
      for (const memory of targets) {
        const id = memory.metadata.id;
        try {
          await project.store.deleteByPath(memory.filePath);
        } catch (error) {
          return failed(
            `could not delete ${memory.filePath}: ${(error as Error).message}`,
          );
        }
        forgotten.push(memory.filePath);
        try {
          await project.searchIndex.remove(id);
          // Also remove the v2-lite knowledge row (+ its tags/connections). This
          // deletes the `knowledge` parent row, which fires ON DELETE CASCADE on
          // any extension `<ext>_meta` table keyed by entry_id (Extension System
          // §5.2/§12). Without this, knowledge/ext rows would be orphaned.
          await project.searchIndex.removeKnowledge(id);
        } catch (error) {
          return failed(
            `deleted ${memory.filePath} but could not remove it from the search index (${(error as Error).message}); run rebuild-index`,
          );
        }
      }

      return {
        success: true,
        forgotten,
        message: `Forgot ${forgotten.length} memor${forgotten.length === 1 ? "y" : "ies"}.`,
      };
    },

    async commit(input: MemoryCommitInput): Promise<MemoryCommitOutput> {
      // Capture status BEFORE commit to count changed files
      const statusBefore = await project.git.status();
      const filesChanged =
        statusBefore.staged.length +
        statusBefore.modified.length +
        statusBefore.untracked.length;

      const hash = await project.git.commit(
        input.message,
        input.type as CommitType,
      );

      return {
        success: true,
        commitHash: hash,
        filesChanged,
      };
    },

    // -- v2-lite tools --------------------------------------------------------

    async memoryStore(input: MemoryStoreInput): Promise<MemoryStoreOutput> {
      const { id, relFilePath, vector } = await writeKnowledgeEntry(input);

      // Connection discovery: find related entries
      let suggestedConnections: MemoryStoreOutput["suggested_connections"] = [];
      try {
        suggestedConnections = await findSimilarEntries(
          `${input.title} ${input.content.slice(0, 100)}`,
          input.content,
          id,
          5,
          vector,
        );
      } catch {
        // Discovery is best-effort
      }

      // Get existing tags for autocomplete
      const existingTags = await project.searchIndex.getExistingTags();

      return {
        id,
        file_path: relFilePath,
        suggested_connections: suggestedConnections,
        existing_tags: existingTags,
      };
    },

    async memoryStoreBatch(
      inputs: MemoryStoreInput[],
      options?: { onProgress?: (done: number, total: number) => void },
    ): Promise<MemoryStoreBatchOutput> {
      // 1. Validate everything first: a bad entry in the middle must not leave half a run behind.
      inputs.forEach((input, index) => {
        const problem = storeInputProblem(input);
        if (problem) throw new Error(`entry ${index}: ${problem}`);
      });

      // 2. What the store already holds, by type + title. Content is read from the file only for a
      //    title match, so a large store costs one index query, not one file read per entry.
      const keyOf = (type: string, title: string) => `${type}\u0000${title}`;
      const existing = new Map<
        string,
        Array<{ id: string; filePath: string; content?: string }>
      >();
      const storedIds = new Set<string>();
      for (const entry of await project.searchIndex.getAllKnowledgeEntries()) {
        const key = keyOf(entry.type, entry.title);
        const list = existing.get(key) ?? [];
        list.push({ id: entry.id, filePath: entry.filePath });
        existing.set(key, list);
        storedIds.add(entry.id);
      }

      // Every connection target must exist before the run. An entry of this batch cannot be a
      // target: its id is assigned while writing, so the file cannot know it.
      inputs.forEach((input, index) => {
        for (const [n, c] of (input.connections ?? []).entries()) {
          if (!storedIds.has(c.target)) {
            throw new Error(
              `entry ${index}: connection ${n}: target ${JSON.stringify(c.target)} is not in the project store (a connection can only point to an entry stored before the import)`,
            );
          }
        }
      });

      const contentOf = (entry: { filePath: string; content?: string }) => {
        if (entry.content === undefined) {
          const abs = join(config.baseDir, entry.filePath);
          entry.content = existsSync(abs)
            ? parseMarkdown(readFileSync(abs, "utf-8")).body.trim()
            : "";
        }
        return entry.content;
      };

      // 3. Decide per input: skip (already stored, or a repeat inside this batch) or store.
      type Row = MemoryStoreBatchOutput["results"][number];
      const results: Row[] = inputs.map((_, index) => ({
        index,
        status: "stored",
        id: "",
        file_path: "",
      }));
      const firstInBatch = new Map<string, number>();
      const repeatOf = new Map<number, number>();
      const toStore: number[] = [];
      inputs.forEach((input, index) => {
        const content = input.content.trim();
        const match = (existing.get(keyOf(input.type, input.title)) ?? []).find(
          (e) => contentOf(e) === content,
        );
        if (match) {
          results[index] = {
            index,
            status: "skipped",
            id: match.id,
            file_path: match.filePath,
          };
          return;
        }
        const batchKey = `${keyOf(input.type, input.title)}\u0000${content}`;
        const first = firstInBatch.get(batchKey);
        if (first !== undefined) {
          repeatOf.set(index, first);
          return;
        }
        firstInBatch.set(batchKey, index);
        toStore.push(index);
      });

      // 4. Embed a chunk in one model call, write it, report progress. Entries are written in input
      //    order, so ids stay sequential per type; a run that dies keeps every finished entry.
      for (let start = 0; start < toStore.length; start += STORE_BATCH_CHUNK) {
        const chunk = toStore.slice(start, start + STORE_BATCH_CHUNK);
        const vectors = await embedding.embedBatch(
          chunk.map((i) => (inputs[i] as MemoryStoreInput).content),
        );
        for (const [n, i] of chunk.entries()) {
          const written = await writeKnowledgeEntry(
            inputs[i] as MemoryStoreInput,
            vectors[n]?.vector,
          );
          results[i] = {
            index: i,
            status: "stored",
            id: written.id,
            file_path: written.relFilePath,
          };
        }
        options?.onProgress?.(
          Math.min(start + chunk.length, toStore.length),
          toStore.length,
        );
      }

      for (const [index, first] of repeatOf) {
        const original = results[first] as Row;
        results[index] = {
          index,
          status: "skipped",
          id: original.id,
          file_path: original.file_path,
        };
      }

      const stored = results.filter((r) => r.status === "stored").length;
      return { stored, skipped: results.length - stored, results };
    },

    async memoryConnect(
      input: MemoryConnectInput,
    ): Promise<MemoryConnectOutput> {
      const inverseType = getInverseType(input.type);

      // Insert forward connection in SQLite
      await project.searchIndex.insertConnection(
        input.source_id,
        input.target_id,
        input.type,
        input.note,
      );

      // Insert inverse connection in SQLite
      await project.searchIndex.insertConnection(
        input.target_id,
        input.source_id,
        inverseType,
        input.note,
      );

      // Update source file frontmatter
      await updateFrontmatterConnections(
        input.source_id,
        input.target_id,
        input.type,
        input.note,
      );

      // Update target file frontmatter (inverse)
      await updateFrontmatterConnections(
        input.target_id,
        input.source_id,
        inverseType,
        input.note,
      );

      return {
        success: true,
        inverse_type: inverseType,
      };
    },

    async memoryTraverse(
      input: MemoryTraverseInput,
    ): Promise<MemoryTraverseOutput> {
      const depth = Math.min(input.depth ?? 1, 2);
      const results: MemoryTraverseOutput["results"] = [];
      const visited = new Set<string>([input.start_id]);

      // BFS traversal
      let currentLevel = [input.start_id];

      for (let d = 1; d <= depth; d++) {
        const nextLevel: string[] = [];

        for (const nodeId of currentLevel) {
          const connections = await project.searchIndex.getConnections(
            nodeId,
            input.direction,
            input.types,
          );

          for (const conn of connections) {
            const neighborId =
              conn.source_id === nodeId ? conn.target_id : conn.source_id;

            if (visited.has(neighborId)) continue;
            visited.add(neighborId);

            // Look up knowledge entry for title and type
            const entry =
              await project.searchIndex.getKnowledgeById(neighborId);

            results.push({
              id: neighborId,
              title: entry?.title ?? neighborId,
              type: entry?.type ?? "unknown",
              connection_type: conn.type,
              distance: d,
            });

            nextLevel.push(neighborId);
          }
        }

        currentLevel = nextLevel;
      }

      return { results };
    },

    async rebuildIndex(): Promise<RebuildIndexOutput> {
      const startTime = Date.now();

      // 1. Walk all markdown files from disk
      const allMemories = await project.store.list();

      // Vor dem Zurücksetzen prüfen: eine Datei mit einem Typ, den dieser Prozess nicht kennt (etwa
      // nach dem Deinstallieren der Erweiterung), scheiterte sonst NACH resetAll und ließ
      // einen halb leeren Index zurück. Dann lieber gar nichts anfassen (Review von #38).
      const knownTypes = new Set<string>([
        ...getRegisteredKnowledgeTypes(),
        "core",
        "semantic",
        "episodic",
        "procedural",
      ]);
      const unknown = new Map<string, number>();
      for (const memory of allMemories) {
        const rawType = (memory.metadata as unknown as Record<string, unknown>)
          .type;
        if (typeof rawType === "string" && !knownTypes.has(rawType)) {
          unknown.set(rawType, (unknown.get(rawType) ?? 0) + 1);
        }
      }
      if (unknown.size > 0) {
        const list = [...unknown]
          .map(([type, n]) => `${type} (${n} ${n === 1 ? "file" : "files"})`)
          .join(", ");
        throw new Error(
          `rebuild-index stopped before changing anything: unknown entry types ${list}. No extension installed in this store declares them (it was uninstalled?). Install the extension that defines them again (through its start file, runCli with { extensions }), then run rebuild-index.`,
        );
      }

      let totalEmbeddings = 0;
      let knowledgeEntries = 0;

      // Type gate derived from the runtime registry (C1): core types PLUS any
      // types registered by installed extensions. A hardcoded set here would
      // silently drop extension entries (e.g. transaction/idea) from the
      // knowledge table on rebuild, breaking every JOIN <ext>_meta query.
      const KNOWLEDGE_TYPES = new Set(getRegisteredKnowledgeTypes());

      // Deferred connections: collected in pass 1, inserted in pass 2
      // after all knowledge entries exist (avoids FK constraint violations).
      const deferredConnections: Array<{
        sourceId: string;
        rawConnections: Array<Record<string, unknown>>;
      }> = [];

      const FORWARD_TYPES = new Set([
        "related",
        "builds_on",
        "contradicts",
        "part_of",
        "supersedes",
      ]);

      // --- Pass 1: Index memories, knowledge entries, and tags ---
      // Contents are embedded in chunks, one model call per chunk instead of one per file (#15).
      // Same vectors as one at a time (mean pooling uses the attention mask).
      const normalized = allMemories.map((memory) => ({
        raw: memory,
        ...normalizeForIndex(memory, KNOWLEDGE_TYPES),
      }));
      // embedBatch sorts by length and chunks internally. If the batch fails, fall back to one
      // text at a time so a single bad text costs only its own vector.
      let vectors: Array<Float32Array | undefined>;
      try {
        vectors = (
          await embedding.embedBatch(normalized.map((n) => n.memory.content))
        ).map((r) => r.vector);
      } catch {
        vectors = [];
        for (const n of normalized) {
          try {
            vectors.push((await embedding.embed(n.memory.content)).vector);
          } catch {
            vectors.push(undefined);
          }
        }
      }

      // 2. Clear all index data — erst jetzt, nach dem Einbetten (#15 bettet alles vorab ein): sonst
      // stand der Index die ganze Einbettungszeit leer, und ein Abbruch ließ ihn leer zurück.
      project.searchIndex.resetAll();

      for (const [index, item] of normalized.entries()) {
        const memory = item.raw;
        const rawFm = memory.metadata as unknown as Record<string, unknown>;
        const rawType = rawFm.type as string;
        const isV2Lite = item.knowledgeType !== null;
        const normalizedMemory = item.memory;

        // Index in memories/FTS/vec (without a vector when embedding failed: best-effort)
        const vector = vectors[index];
        if (vector) {
          await project.searchIndex.index(
            Object.assign({}, normalizedMemory, { embedding: vector }),
          );
          totalEmbeddings++;
        } else {
          await project.searchIndex.index(normalizedMemory);
        }

        if (isV2Lite) {
          const knType = rawType as KnowledgeType;
          const id = normalizedMemory.metadata.id;
          const title = normalizedMemory.metadata.title;
          const created = new Date(
            normalizedMemory.metadata.createdAt,
          ).toISOString();
          const updated = new Date(
            normalizedMemory.metadata.updatedAt,
          ).toISOString();

          // Index in knowledge table
          await project.searchIndex.indexKnowledge({
            id,
            title,
            type: knType,
            filePath: memory.filePath,
            createdAt: created,
            updatedAt: updated,
            accessCount: 0,
            tags: [],
          });

          // Index tags
          const tags = Array.isArray(rawFm.tags)
            ? (rawFm.tags as string[]).map((t) => String(t).toLowerCase())
            : [];
          if (tags.length > 0) {
            await project.searchIndex.insertTags(id, tags);
          }

          // Defer connections for pass 2
          const connections = Array.isArray(rawFm.connections)
            ? (rawFm.connections as Array<Record<string, unknown>>)
            : [];
          if (connections.length > 0) {
            deferredConnections.push({
              sourceId: id,
              rawConnections: connections,
            });
          }

          knowledgeEntries++;
        }
      }

      // --- Pass 2: Insert connections (all knowledge entries now exist) ---
      for (const { sourceId, rawConnections } of deferredConnections) {
        for (const conn of rawConnections) {
          if (conn.target && conn.type) {
            const connType = String(conn.type) as Connection["type"];
            const connNote = conn.note ? String(conn.note) : undefined;
            await project.searchIndex.insertConnection(
              sourceId,
              String(conn.target),
              connType,
              connNote,
            );
            if (FORWARD_TYPES.has(connType)) {
              const inverseType = getInverseType(
                connType as Parameters<typeof getInverseType>[0],
              );
              await project.searchIndex.insertConnection(
                String(conn.target),
                sourceId,
                inverseType,
                connNote,
              );
            }
          }
        }
      }

      // Reconcile extension tables against the rebuilt knowledge set. resetAll
      // suppressed CASCADE so ext rows survived the wipe; rebuild re-inserted
      // every still-existing entry. Any ext row whose entry_id was NOT
      // re-inserted (its .md was deleted out-of-band) is now a dangling orphan —
      // SQLite won't re-validate it. Markdown is the source of truth, so prune
      // those orphans here (this is the orchestrator's job, keeping the search
      // module's resetAll free of extension-table knowledge).
      //
      // Drive this off the `extensions` REGISTRY table, not the in-memory
      // loadedExtensions: an extension that is installed but not currently loaded
      // (e.g. dropped from AVAILABLE_EXTENSIONS) still has a table whose orphans
      // must be reconciled.
      const extDb = project.searchIndex.extensionDb();
      const extTables = extDb.all<{ table_name: string }>(
        "SELECT table_name FROM extensions",
      );
      for (const { table_name } of extTables) {
        try {
          extDb.run(
            `DELETE FROM ${table_name} WHERE entry_id NOT IN (SELECT id FROM knowledge)`,
          );
        } catch {
          // Table may not exist (extension uninstalled mid-rebuild) — ignore.
        }
      }

      return {
        totalDocuments: allMemories.length,
        totalEmbeddings,
        knowledgeEntries,
        elapsed: Date.now() - startTime,
      };
    },

    async consolidate(
      input?: ConsolidationInput,
    ): Promise<ConsolidationOutput> {
      const consolidator = createConsolidationAgent();
      const dryRun = input?.dryRun ?? false;

      // Gather session notes
      const notes = (session?.notes ?? []).map((n) => ({
        noteId: n.noteId,
        content: n.content,
        type: n.type,
        importance: n.importance,
        tags: n.tags,
      }));

      if (notes.length === 0) {
        return {
          actions: [],
          filesCreated: 0,
          tagsNormalized: 0,
          duplicatesSkipped: 0,
          subsumed: 0,
        };
      }

      // Gather existing entries for dedup/subsumption checks
      const allKnowledge = await project.searchIndex.getAllKnowledgeEntries();
      const existingEntries: ExistingEntry[] = [];
      for (const entry of allKnowledge) {
        try {
          const mem = await project.store.readByPath(entry.filePath);
          existingEntries.push({
            id: entry.id,
            title: entry.title,
            content: mem.content,
            type: entry.type,
            tags: entry.tags,
          });
        } catch {
          // File may not exist
        }
      }

      const actions = consolidator.buildPlan(notes, existingEntries);

      if (dryRun) {
        return {
          actions,
          filesCreated: actions.filter((a) => a.type === "create_file").length,
          tagsNormalized: actions.filter((a) => a.type === "normalize_tags")
            .length,
          duplicatesSkipped: actions.filter((a) => a.type === "skip_duplicate")
            .length,
          subsumed: actions.filter((a) => a.type === "subsume").length,
        };
      }

      // Execute actions
      let filesCreated = 0;
      let tagsNormalized = 0;
      let duplicatesSkipped = 0;
      let subsumed = 0;

      for (const action of actions) {
        switch (action.type) {
          case "create_file": {
            if (action.targetType && action.content) {
              await this.memoryStore({
                title: action.title ?? "Untitled",
                type: action.targetType,
                content: action.content,
                tags: action.tags,
              });
              filesCreated++;
            }
            break;
          }
          case "subsume": {
            if (action.targetType && action.content && action.supersedesId) {
              await this.memoryStore({
                title: action.title ?? "Untitled",
                type: action.targetType,
                content: action.content,
                tags: action.tags,
                connections: [
                  {
                    target: action.supersedesId,
                    type: "supersedes",
                    note: "Superseded by consolidation",
                  },
                ],
              });
              subsumed++;
              filesCreated++;
            }
            break;
          }
          case "skip_duplicate": {
            duplicatesSkipped++;
            break;
          }
          case "normalize_tags": {
            tagsNormalized++;
            break;
          }
        }
      }

      return {
        actions,
        filesCreated,
        tagsNormalized,
        duplicatesSkipped,
        subsumed,
      };
    },

    async getArchiveCandidates(options?: {
      maxAgeDays?: number;
      minAccessCount?: number;
    }): Promise<DecayOutput> {
      const maxAgeDays = options?.maxAgeDays ?? 90;
      const minAccessCount = options?.minAccessCount ?? 2;
      const now = Date.now();

      const allEntries = await project.searchIndex.getAllKnowledgeEntries();
      const candidates: ArchiveCandidate[] = [];

      for (const entry of allEntries) {
        // Calculate days since last access
        const lastAccessTime = entry.lastAccessed
          ? new Date(entry.lastAccessed).getTime()
          : new Date(entry.createdAt).getTime();
        const daysSinceAccess = (now - lastAccessTime) / (1000 * 60 * 60 * 24);

        // Skip recently accessed entries
        if (
          daysSinceAccess < maxAgeDays &&
          entry.accessCount >= minAccessCount
        ) {
          continue;
        }

        // Determine importance from entry type heuristic
        const importance: "high" | "medium" | "low" =
          entry.type === "decision" || entry.type === "pattern"
            ? "high"
            : entry.type === "incident" || entry.type === "workflow"
              ? "medium"
              : "low";

        // Importance-weighted threshold: high-importance entries need more staleness
        const effectiveMaxAge =
          importance === "high"
            ? maxAgeDays * 2
            : importance === "medium"
              ? maxAgeDays * 1.5
              : maxAgeDays;

        if (
          daysSinceAccess < effectiveMaxAge &&
          entry.accessCount >= minAccessCount
        ) {
          continue;
        }

        // Connection-awareness: check active connections (PRD 10.2)
        const activeConnections =
          await project.searchIndex.getActiveConnectionCount(entry.id);

        if (activeConnections > 0) {
          // Connected but stale — don't suggest archiving
          candidates.push({
            id: entry.id,
            title: entry.title,
            type: entry.type,
            lastAccessed: entry.lastAccessed ?? null,
            accessCount: entry.accessCount,
            daysSinceAccess: Math.round(daysSinceAccess),
            importance,
            activeConnections,
            status: "connected_but_stale",
            reason: `${activeConnections} active connection(s) — review rather than archive`,
          });
        } else {
          // No connections, stale — archive candidate
          candidates.push({
            id: entry.id,
            title: entry.title,
            type: entry.type,
            lastAccessed: entry.lastAccessed ?? null,
            accessCount: entry.accessCount,
            daysSinceAccess: Math.round(daysSinceAccess),
            importance,
            activeConnections: 0,
            status: "archive_candidate",
            reason: `Not accessed for ${Math.round(daysSinceAccess)} days, ${entry.accessCount} total accesses`,
          });
        }
      }

      // Sort: archive candidates first, then by staleness
      candidates.sort((a, b) => {
        if (a.status !== b.status) {
          return a.status === "archive_candidate" ? -1 : 1;
        }
        return b.daysSinceAccess - a.daysSinceAccess;
      });

      return {
        candidates,
        totalEvaluated: allEntries.length,
        totalCandidates: candidates.length,
      };
    },

    async setExtensionData(
      id: string,
      name: string,
      data: Record<string, unknown>,
    ): Promise<void> {
      // C3: write the ext.<name> frontmatter block on the project-store entry.
      // 1. resolve id → file (project store only, C6)
      const memory = await project.store.read(id);
      const absPath = join(config.baseDir, memory.filePath);
      // 2. parse, 3. set flat literal key (yaml preserves "ext.<name>")
      const raw = readFileSync(absPath, "utf-8");
      const doc = parseMarkdown(raw);
      doc.frontmatter[`ext.${name}`] = data;
      // 4. serialize + write. No core re-index: ext.* is not FTS/vector indexed;
      //    its structured copy lives in <ext>_meta.
      writeFileSync(absPath, serializeMarkdown(doc));
    },

    getLoadedExtensions(): LoadedExtension[] {
      // Copy so callers can't mutate the system's internal list.
      return [...loadedExtensions];
    },

    async installExtensionByName(name: string): Promise<void> {
      const ext = available.find((e) => e.name === name);
      if (!ext) throw new Error(`Unknown extension: ${name}`);
      const ctx = buildExtensionContext();
      await installExtension(ctx, ext);
      // Activate immediately in-process: add to the loaded set so its tools are
      // dispatchable without requiring another start(). installExtension already
      // registered its knowledge types + ran onInstall on the same context.
      loadedExtensions = [
        ...loadedExtensions.filter((l) => l.extension.name !== name),
        { extension: ext, tools: ext.tools, context: ctx },
      ];
    },

    async uninstallExtensionByName(name: string): Promise<void> {
      const ext = available.find((e) => e.name === name);
      if (!ext) throw new Error(`Unknown extension: ${name}`);
      await uninstallExtension(buildExtensionContext(), ext);
      // Drop it from the loaded set so its tools stop dispatching in-process.
      loadedExtensions = loadedExtensions.filter(
        (l) => l.extension.name !== name,
      );
    },

    listExtensions() {
      const installed = new Set(
        listInstalledExtensions(buildExtensionContext()).map((r) => r.name),
      );
      return available.map((e) => ({
        name: e.name,
        version: e.version,
        description: e.description,
        installed: installed.has(e.name),
      }));
    },

    extensionStatus(name: string) {
      const ext = available.find((e) => e.name === name);
      if (!ext) return null;
      const ctx = buildExtensionContext();
      const row = listInstalledExtensions(ctx).find((r) => r.name === name);
      let rowCount: number | undefined;
      if (row) {
        try {
          rowCount = ctx.db.get<{ c: number }>(
            `SELECT COUNT(*) AS c FROM ${row.table_name}`,
          )?.c;
        } catch {
          rowCount = undefined;
        }
      }
      return {
        name: ext.name,
        version: row?.version ?? ext.version,
        description: row?.description ?? ext.description,
        installed: row !== undefined,
        installedAt: row?.installed_at,
        table: row?.table_name,
        rowCount,
        tools: ext.tools.map((t) => t.name),
      };
    },

    async getExtensionData<T = unknown>(
      id: string,
      name: string,
    ): Promise<T | null> {
      const memory = await project.store.read(id);
      const absPath = join(config.baseDir, memory.filePath);
      const raw = readFileSync(absPath, "utf-8");
      const doc = parseMarkdown(raw);
      const value = doc.frontmatter[`ext.${name}`];
      return value === undefined ? null : (value as T);
    },

    async start(): Promise<void> {
      session = {
        sessionId: randomUUID(),
        startedAt: Date.now(),
        notes: [],
      };

      // Ensure project .gitignore contains .agent-memory/
      ensureGitignore(config.baseDir);

      // Ensure base directories exist
      await mkdir(config.baseDir, { recursive: true });

      // Initialize project git if needed
      const initialized = await project.git.isInitialized();
      if (!initialized) {
        await project.git.init();
      }

      // Initialize global store if configured
      if (global && config.globalDir) {
        await mkdir(config.globalDir, { recursive: true });
        const globalInitialized = await global.git.isInitialized();
        if (!globalInitialized) {
          await global.git.init();
        }
        await global.store.loadCore();
      }

      // Load core memories
      await project.store.loadCore();

      // Extension System (C4/C6): load installed extensions on the PROJECT store's
      // connection. Runs after the store is ready and before any tool dispatch,
      // so extension knowledgeTypes register in time. The facade (createMemoryApi)
      // is built from this same orchestrator so extensions reach the core through
      // the sanctioned integration point.
      loadedExtensions = await loadExtensions({
        db: project.searchIndex.extensionDb(),
        memoryPath: config.baseDir,
        memory: createMemoryApi(system),
        available,
      });
    },

    async stop(): Promise<void> {
      // Cleanup
      project.searchIndex.close();
      if (global) {
        global.searchIndex.close();
      }
      session = null;
    },
  };

  /** Build an ExtensionContext bound to the project store + core facade. Used by
   *  install/uninstall/list. Defined after `system` so the facade can reach it. */
  function buildExtensionContext(): ExtensionContext {
    return {
      db: project.searchIndex.extensionDb(),
      memory: createMemoryApi(system),
      memoryPath: config.baseDir,
      log: {
        info: (m) => console.error(`[ext] ${m}`),
        warn: (m) => console.error(`[ext] WARN ${m}`),
        error: (m) => console.error(`[ext] ERROR ${m}`),
      },
    };
  }

  return system;
}
