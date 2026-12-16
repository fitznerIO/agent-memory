import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { newStemmer } from "snowball-stemmers";
import * as sqliteVec from "sqlite-vec";
import type { MemoryConfig } from "../shared/config.ts";
import { FullTextQueryError } from "../shared/errors.ts";
import { getIdPrefix } from "../shared/knowledge-types.ts";
import type {
  Connection,
  ConnectionType,
  ExtensionDB,
  HybridSearchOptions,
  InverseConnectionType,
  KnowledgeEntry,
  KnowledgeType,
  Memory,
  SearchResult,
} from "../shared/types.ts";
import type { ConnectionRow, IndexStats, SearchIndex } from "./types.ts";

// Snowball stemmers for German and English
const germanStemmer = newStemmer("german");
const englishStemmer = newStemmer("english");

/**
 * Row shape returned from the memories table.
 */
interface MemoryRow {
  rowid: number;
  id: string;
  file_path: string;
  content: string;
  memory_type: string;
  importance: string;
  created_at: number;
  updated_at: number;
  last_accessed_at: number;
  title: string | null;
  tags: string | null;
  source: string | null;
}

/**
 * Row shape for FTS search results joined with memories.
 */
interface FtsResultRow extends MemoryRow {
  bm25_score: number;
}

/**
 * Row shape for vector search results.
 */
interface VecResultRow {
  memory_rowid: number;
  distance: number;
}

// Common German verb/adjective prefixes that change meaning but share the root
const GERMAN_PREFIXES = ["un", "ver", "be", "ent", "er", "zer", "miss", "ge"];

/**
 * Stem a single word with both German and English Snowball stemmers.
 * Returns the stem only when it differs from the lowercase original,
 * to avoid duplicating identical tokens in the FTS index.
 */
function stemWord(word: string): string | null {
  const lower = word.toLowerCase();
  if (lower.length < 3) return null; // skip short words

  const deStem = germanStemmer.stem(lower);
  if (deStem && deStem !== lower && deStem.length >= 2) return deStem;

  const enStem = englishStemmer.stem(lower);
  if (enStem && enStem !== lower && enStem.length >= 2) return enStem;

  return null;
}

/**
 * Collect all relevant stems for a word, including:
 * 1. Primary Snowball stem (German → English fallback)
 * 2. Prefix-stripped stems (un-, ver-, be-, etc.) to match across prefixed variants
 * 3. Fuzzy stems: drop last char from stems >= 8 chars to unify verb form
 *    variations (e.g. "verschlusseln" / "verschlusselt" → "verschlussel")
 */
function collectStems(word: string): string[] {
  const lower = word.toLowerCase();
  if (lower.length < 3) return [];

  const stems = new Set<string>();

  // Primary stem
  const primary = stemWord(word);
  if (primary) {
    stems.add(primary);
    // Fuzzy stem: truncate last char for long stems to unify verb forms
    if (primary.length >= 8) {
      stems.add(primary.slice(0, -1));
    }
  }

  // Prefix-stripped stems: strip common German prefixes and re-stem
  for (const prefix of GERMAN_PREFIXES) {
    if (lower.startsWith(prefix) && lower.length > prefix.length + 3) {
      const stripped = lower.slice(prefix.length);
      const strippedStem = germanStemmer.stem(stripped);
      if (
        strippedStem &&
        strippedStem !== stripped &&
        strippedStem.length >= 3
      ) {
        stems.add(strippedStem);
        if (strippedStem.length >= 8) {
          stems.add(strippedStem.slice(0, -1));
        }
      }
    }
  }

  // Remove the original word if it ended up in the set
  stems.delete(lower);

  return [...stems];
}

/**
 * Fold text for comparisons that should not care how a German word was typed: lower case, umlauts
 * and ß spelled out (ä → ae, ö → oe, ü → ue, ß → ss), other accents on Latin letters dropped
 * (é → e). "Grün" and "Gruen" both become "gruen". NFC first, so a decomposed "u + ◌̈" is an
 * umlaut too and not a "u" whose mark the last step strips. Only the Latin combining accents
 * (U+0300–U+036F) are dropped: in Devanagari or Thai a vowel sign is part of the word.
 */
// The block "Combining Diacritical Marks" — the accents NFD splits off Latin letters.
// biome-ignore lint/suspicious/noMisleadingCharacterClass: a range of lone combining marks, on purpose
const LATIN_ACCENTS = /[\u0300-\u036f]/g;

function foldSpelling(text: string): string {
  return text
    .normalize("NFC")
    .toLowerCase()
    .replace(/ä/g, "ae")
    .replace(/ö/g, "oe")
    .replace(/ü/g, "ue")
    .replace(/ß/g, "ss")
    .normalize("NFD")
    .replace(LATIN_ACCENTS, "");
}

const SPELLED_OUT_PAIR = /ae|oe|ue|ss/g;
const UMLAUT_OF: Record<string, string> = {
  ae: "ä",
  oe: "ö",
  ue: "ü",
  ss: "ß",
};

/** Beyond five pairs in one word only the first five vary (32 spellings at most). */
const MAX_SPELLING_PAIRS = 5;
const MAX_SPELLINGS = 1 << MAX_SPELLING_PAIRS;

/**
 * Every spelling of a query word that foldSpelling treats as the same word, for the exact-match
 * candidate search: the spelled-out form and each of its ae/oe/ue/ss written as ä/ö/ü/ß, in every
 * combination. "Fußgaenger" → fussgaenger, fußgaenger, fussgänger, fußgänger — so an entry is found
 * however it mixes the two ways of writing. Most combinations are no word ("neue" → "neüe"), and
 * the tokenizer folds ü to u, so "grün" also matches "Grund": such rows fail the exact-match check
 * and are skipped, which is why the candidate search reads far more rows than it keeps.
 */
function spellings(word: string): string[] {
  const base = foldSpelling(word);
  const pairs = [...base.matchAll(SPELLED_OUT_PAIR)].slice(
    0,
    MAX_SPELLING_PAIRS,
  );
  const out: string[] = [];
  for (let mask = 0; mask < 1 << pairs.length; mask++) {
    let spelling = "";
    let pos = 0;
    pairs.forEach((pair, i) => {
      if (!(mask & (1 << i))) return;
      spelling += base.slice(pos, pair.index) + UMLAUT_OF[pair[0]];
      pos = (pair.index ?? 0) + 2;
    });
    out.push((spelling + base.slice(pos)).normalize("NFC"));
  }
  return out;
}

/**
 * Preprocess text for FTS5 indexing:
 * 1. Optionally prepend the document title for title-match boosting
 * 2. Expand hyphenated terms: "KI-Services" → "KI-Services KI Services"
 * 3. Append unique stems (primary + prefix-stripped + fuzzy) so that
 *    morphological variants match in the FTS index.
 */
function preprocessForFts(text: string, title?: string): string {
  // Prepend title so title terms get indexed and boost BM25 relevance
  let result = title ? `${title} ${text}` : text;

  // Expand hyphens
  result = result.replace(/\b(\w+)-(\w+)\b/g, (match, a, b) => {
    return `${match} ${a} ${b}`;
  });

  // Collect all stems (primary + prefix-stripped + fuzzy) for words ≥ 3 chars
  const words = result.match(/\b\w{3,}\b/g);
  if (words) {
    const allStems = new Set<string>();
    for (const w of words) {
      for (const s of collectStems(w)) {
        allStems.add(s);
      }
    }
    if (allStems.size > 0) {
      result += ` ${[...allStems].join(" ")}`;
    }
  }

  return result;
}

/**
 * Type-based weight multiplier for hybrid scoring.
 * Higher-value knowledge types (decisions, patterns) get a boost,
 * lower-value types (sessions, notes) get a slight penalty.
 */
const TYPE_WEIGHT: Record<string, number> = {
  decision: 1.15,
  pattern: 1.1,
  incident: 1.05,
  workflow: 1.0,
  entity: 1.0,
  note: 0.95,
  session: 0.9,
};

/**
 * True only for the errors FTS5 raises when it cannot parse the MATCH expression itself.
 *
 * The distinction matters because these are the only failures searchText() is allowed to swallow:
 * the expression is built from user input, so a rejected one means "no FTS hits", not "the index
 * is broken". Everything else must keep throwing — `no such table` (index not built), a closed
 * database (bun:sqlite raises a plain `Error: Statement has finalized`, not a SQLiteError), disk
 * I/O. Matching on the class alone is not enough: `no such table` is a SQLiteError too.
 *
 * `no such column` is on the list because the SQL around the MATCH is a fixed literal — the only
 * place a column name can come from here is the query, where FTS5 reads `foo:` and `-foo` as
 * column syntax.
 */
const FTS_QUERY_ERROR =
  /^(fts5:|no such column:|unterminated string|unknown special query)/i;

function isFtsQueryError(error: unknown): boolean {
  return error instanceof Error && FTS_QUERY_ERROR.test(error.message);
}

/** Words FTS5 reads as operators when written in upper case. */
const FTS_OPERATOR_WORDS = new Set(["AND", "OR", "NOT", "NEAR"]);

/**
 * Sanitize a query string for FTS5 MATCH syntax.
 * Removes characters that would cause FTS5 parse errors (/, ., -, etc.) and appends stems
 * so that morphological variants match indexed stems.
 */
function sanitizeFtsQuery(query: string): string {
  let sanitized = query;

  // Keep letters, digits, underscore and whitespace — drop everything else.
  //
  // This is a whitelist on purpose. The previous blacklist of "special" characters kept missing
  // ones that FTS5 treats as syntax, and each miss was a hard parse error rather than a bad result:
  //   * the hyphen — `-token` is column-exclusion syntax, so "NEUSTART-ÜBERGABE" threw
  //     "no such column: ÜBERGABE" (a split regex /\b(\w+)-(\w+)\b/g was tried first and missed
  //     both chained hyphens like "2026-08-27" and non-ASCII words, since \w and \b are ASCII-only
  //     without the u flag);
  //   * comma and semicolon — plain syntax errors, and both are ordinary in German queries.
  // A blacklist can always miss the next one; this cannot. \p{L} keeps umlauts and every other
  // script intact, which the ASCII-only \w did not.
  sanitized = sanitized.replace(/[^\p{L}\p{N}_\s]/gu, " ");

  // Collapse multiple spaces
  sanitized = sanitized.replace(/\s+/g, " ").trim();

  // Reject empty or too-short queries
  if (sanitized.length < 2) return "";

  // Expand each word with all stems (primary + prefix-stripped + fuzzy) using OR groups:
  // "Stundensätze regulatorisch" → "(Stundensätze OR stundensatz) AND (regulatorisch OR regulator)"
  // FTS5 requires explicit AND when mixing OR groups (implicit AND + OR crashes).
  // Upper-case AND, OR, NOT and NEAR are FTS5 operators, also inside an OR group: "bread AND
  // butter" became "bread AND AND AND (butter OR butt)", a syntax error, and the search lost its
  // full-text channel (#32). Lower-cased they are ordinary words; matching ignores case anyway.
  const words = sanitized
    .split(/\s+/)
    .filter((w) => w.length >= 2)
    .map((w) => (FTS_OPERATOR_WORDS.has(w) ? w.toLowerCase() : w));
  if (words.length > 0) {
    const groups: string[] = [];
    let hasOrGroup = false;
    for (const w of words) {
      const stems = collectStems(w);
      if (stems.length > 0) {
        groups.push(`(${w} OR ${stems.join(" OR ")})`);
        hasOrGroup = true;
      } else {
        groups.push(w);
      }
    }
    // Use explicit AND when any OR group is present (FTS5 syntax requirement)
    return hasOrGroup ? groups.join(" AND ") : groups.join(" ");
  }

  return sanitized;
}

/**
 * Query words of up to this many letters (as typed: "Tür" is three) only count as an exact match
 * when they stand alone as a word. Longer ones count anywhere, also inside a compound.
 *
 * German builds compounds, so "Kontingent" should find "Wochenkontingent" and "Backup" should find
 * "Backups" — a word-boundary rule would miss both, and the plural and genitive of every name.
 * For short words a substring is mostly noise: "KI" is in "Kinder", "Bot" in "Botschaft", "App"
 * in "Apple". Three is where that noise stops being the rule; a four-letter word can still hit a
 * longer one ("Test" in "latest"), which then only moves up among the entries that contain it.
 */
const WHOLE_WORD_MAX_LENGTH = 3;

// Letters, combining marks (part of the word in many scripts) and digits.
const ALNUM = "[\\p{L}\\p{M}\\p{N}]";
const NOT_ALNUM = "[^\\p{L}\\p{M}\\p{N}]";

/**
 * The words of a query for exact matching: split at whitespace, each word into its runs of letters
 * and digits — "2026-09-15" is one word with the parts 2026, 09, 15. A word whose letters and
 * digits add up to one character is dropped.
 */
function exactQueryWords(query: string): string[][] {
  return (
    query
      .normalize("NFC")
      .split(/\s+/)
      .map((word) =>
        word.split(/[^\p{L}\p{M}\p{N}]+/u).filter((p) => p.length > 0),
      )
      // Letters and digits only: marks alone fold to nothing in Latin text, and an empty
      // pattern is "contained" in every entry.
      .filter(
        (parts) => (parts.join("").match(/[\p{L}\p{N}]/gu)?.length ?? 0) >= 2,
      )
  );
}

/**
 * One test per query word for the exact-match check in searchHybrid, each over text already
 * passed through foldSpelling. Empty when the query has no such word — then nothing is an exact
 * match and the ranking is the plain hybrid one.
 *
 * A word with punctuation inside — a date like "2026-09-15", an id like "dec-012" — counts only
 * with its parts in that order and nothing but punctuation or spaces between them, not as parts
 * scattered over the text. A short part at either end must not run on into a longer word.
 */
function exactWordTests(query: string): Array<(folded: string) => boolean> {
  return exactQueryWords(query).map((parts) => {
    const start =
      (parts[0] as string).length <= WHOLE_WORD_MAX_LENGTH
        ? `(?<!${ALNUM})`
        : "";
    const end =
      (parts[parts.length - 1] as string).length <= WHOLE_WORD_MAX_LENGTH
        ? `(?!${ALNUM})`
        : "";
    // Parts are letters and digits only, so they need no escaping.
    const body = parts.map(foldSpelling).join(`${NOT_ALNUM}+`);
    const re = new RegExp(start + body + end, "u");
    return (text) => re.test(text);
  });
}

/** How many rows the exact-match candidate query reads at most (see searchHybrid). */
const MAX_CANDIDATE_ROWS = 1000;

/**
 * The FTS5 query that fetches exact-match candidates, or null when the query has no word.
 *
 * The regular full-text query cannot be used for this: it matches stems and German prefixes, and
 * it never matches "Rueckmeldung" for "Rückmeldung", the plural "Backups" for "Backup" (unless a
 * stem happens to agree) or a date as one piece. Changing it would change the ranking of every
 * search. This one is only used to find entries the exact-match check then confirms:
 * - a word: any of its spellings (see spellings), as a word beginning when it is longer than
 *   WHOLE_WORD_MAX_LENGTH ("backup"* finds "Backups");
 * - a word with punctuation inside: its parts as a phrase, "2026 09 15", in every spelling of its
 *   parts (at most MAX_SPELLINGS phrases);
 * - every term lower case and quoted, so no query word is read as FTS5 syntax (AND, OR, NOT).
 */
function exactCandidateQuery(query: string): string | null {
  const groups = exactQueryWords(query).map((parts) => {
    const prefix =
      (parts[parts.length - 1] as string).length > WHOLE_WORD_MAX_LENGTH
        ? "*"
        : "";
    let phrases = [""];
    for (const part of parts) {
      phrases = phrases
        .flatMap((p) => spellings(part).map((s) => (p ? `${p} ${s}` : s)))
        .slice(0, MAX_SPELLINGS);
    }
    return `(${phrases.map((p) => `"${p}"${prefix}`).join(" OR ")})`;
  });
  return groups.length > 0 ? groups.join(" AND ") : null;
}

function rowToMemory(row: MemoryRow): Memory {
  return {
    metadata: {
      id: row.id,
      title: row.title ?? "",
      type: row.memory_type as Memory["metadata"]["type"],
      tags: row.tags ? (JSON.parse(row.tags) as string[]) : [],
      importance: row.importance as Memory["metadata"]["importance"],
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      lastAccessedAt: row.last_accessed_at,
      source: row.source ?? "",
    },
    content: row.content,
    filePath: row.file_path,
  };
}

/**
 * Split a SQL file into individual statements and execute each one.
 * Handles semicolons inside trigger bodies by tracking BEGIN/END blocks.
 */
function execSchema(db: Database, sql: string): void {
  const lines = sql.split("\n");
  let current = "";
  let inTrigger = false;

  for (const line of lines) {
    const trimmed = line.trim();

    // Skip empty lines and comments
    if (trimmed === "" || trimmed.startsWith("--")) {
      continue;
    }

    current += (current ? "\n" : "") + line;

    // Detect trigger BEGIN
    if (/\bBEGIN\b/i.test(trimmed) && /\bTRIGGER\b/i.test(current)) {
      inTrigger = true;
    }

    // Inside a trigger, look for END; to close it
    if (inTrigger) {
      if (/^END\s*;?\s*$/i.test(trimmed)) {
        inTrigger = false;
        db.run(current.replace(/;\s*$/, ""));
        current = "";
      }
    } else if (trimmed.endsWith(";")) {
      // Regular statement ending with semicolon
      db.run(current.replace(/;\s*$/, ""));
      current = "";
    }
  }

  // Handle any remaining statement without trailing semicolon
  if (current.trim().length > 0) {
    db.run(current.trim().replace(/;\s*$/, ""));
  }
}

let sqliteConfigured = false;

function ensureCustomSQLite(): void {
  if (!sqliteConfigured && process.platform === "darwin") {
    try {
      Database.setCustomSQLite("/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib");
    } catch {
      // Already configured (e.g., by test helper)
    }
  }
  sqliteConfigured = true;
}

function initDatabase(config: MemoryConfig): Database {
  ensureCustomSQLite();

  const db = new Database(config.sqlitePath);

  // Load sqlite-vec extension
  sqliteVec.load(db);

  // Set pragmas
  db.run("PRAGMA journal_mode = WAL");
  db.run("PRAGMA synchronous = NORMAL");
  db.run("PRAGMA foreign_keys = ON");
  db.run("PRAGMA cache_size = -64000");

  // Execute schema from file
  const schemaPath = join(dirname(import.meta.dir), "search", "schema.sql");
  const schema = readFileSync(schemaPath, "utf-8");
  execSchema(db, schema);

  // Add extra columns for fields not in the original schema.
  // Use try/catch since ALTER TABLE does not support IF NOT EXISTS.
  try {
    db.run("ALTER TABLE memories ADD COLUMN title TEXT DEFAULT ''");
  } catch {
    // Column already exists
  }
  try {
    db.run("ALTER TABLE memories ADD COLUMN tags TEXT DEFAULT '[]'");
  } catch {
    // Column already exists
  }
  try {
    db.run("ALTER TABLE memories ADD COLUMN source TEXT DEFAULT ''");
  } catch {
    // Column already exists
  }

  return db;
}

export function createSearchIndex(config: MemoryConfig): SearchIndex {
  const db = initDatabase(config);

  // Cached prepared statements
  const insertMemory = db.query(`
    INSERT OR REPLACE INTO memories (id, file_path, content, memory_type, importance, created_at, updated_at, last_accessed_at, title, tags, source)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const selectRowid = db.query<{ rowid: number }, [string]>(
    "SELECT rowid FROM memories WHERE id = ?",
  );

  const deleteVecByRowid = db.query(
    "DELETE FROM memories_vec WHERE memory_rowid = ?",
  );

  const insertVec = db.query(
    "INSERT INTO memories_vec (memory_rowid, embedding) VALUES (?, ?)",
  );

  const deleteMemory = db.query("DELETE FROM memories WHERE id = ?");

  // Manual FTS management (standalone table, no triggers):
  // stores preprocessed+stemmed content for search, memories table keeps original
  const insertFts = db.query(
    "INSERT OR REPLACE INTO memories_fts(rowid, content) VALUES (?, ?)",
  );
  const deleteFtsByRowid = db.query("DELETE FROM memories_fts WHERE rowid = ?");

  const searchFts = db.query<FtsResultRow, [string, number]>(`
    SELECT m.*, bm25(memories_fts) AS bm25_score
    FROM memories_fts fts
    JOIN memories m ON m.rowid = fts.rowid
    WHERE memories_fts MATCH ?
    ORDER BY bm25(memories_fts) ASC
    LIMIT ?
  `);

  const searchVec = db.query<VecResultRow, [Float32Array, number]>(`
    SELECT memory_rowid, distance
    FROM memories_vec
    WHERE embedding MATCH ?
    ORDER BY distance
    LIMIT ?
  `);

  const selectByRowid = db.query<MemoryRow, [number]>(
    "SELECT * FROM memories WHERE rowid = ?",
  );

  const selectAll = db.query<MemoryRow, []>("SELECT * FROM memories");

  const countDocuments = db.query<{ cnt: number }, []>(
    "SELECT COUNT(*) AS cnt FROM memories",
  );

  const countEmbeddings = db.query<{ cnt: number }, []>(
    "SELECT COUNT(*) AS cnt FROM memories_vec",
  );

  const indexMemory = db.transaction(
    (memory: Memory, embedding?: Float32Array) => {
      // Check if memory already exists (for re-indexing)
      const existing = selectRowid.get(memory.metadata.id);
      if (existing) {
        deleteVecByRowid.run(existing.rowid);
        deleteFtsByRowid.run(existing.rowid);
      }

      // Store ORIGINAL content in memories table (for retrieval)
      insertMemory.run(
        memory.metadata.id,
        memory.filePath,
        memory.content,
        memory.metadata.type,
        memory.metadata.importance,
        memory.metadata.createdAt,
        memory.metadata.updatedAt,
        memory.metadata.lastAccessedAt,
        memory.metadata.title,
        JSON.stringify(memory.metadata.tags),
        memory.metadata.source,
      );

      // Get the rowid for the vec and FTS tables
      const row = selectRowid.get(memory.metadata.id);
      if (!row) {
        throw new Error(
          `Failed to retrieve rowid for memory ${memory.metadata.id}`,
        );
      }

      // Index PREPROCESSED content into FTS (title + stems + hyphens expanded)
      insertFts.run(
        row.rowid,
        preprocessForFts(memory.content, memory.metadata.title),
      );

      // Insert embedding if provided
      if (embedding) {
        insertVec.run(row.rowid, embedding);
      }
    },
  );

  const removeMemory = db.transaction((id: string) => {
    const existing = selectRowid.get(id);
    if (existing) {
      deleteVecByRowid.run(existing.rowid);
      deleteFtsByRowid.run(existing.rowid);
    }
    deleteMemory.run(id);
  });

  // -- v2-lite: Knowledge prepared statements ---------------------------------

  const insertKnowledge = db.query(`
    INSERT OR REPLACE INTO knowledge (id, title, type, file_path, created_at, updated_at, last_accessed, access_count)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const selectKnowledge = db.query<
    {
      id: string;
      title: string;
      type: string;
      file_path: string;
      created_at: string;
      updated_at: string;
      last_accessed: string | null;
      access_count: number;
    },
    [string]
  >("SELECT * FROM knowledge WHERE id = ?");

  const deleteKnowledge = db.query("DELETE FROM knowledge WHERE id = ?");

  const selectMaxIdForType = db.query<{ max_id: string | null }, [string]>(
    "SELECT MAX(id) as max_id FROM knowledge WHERE type = ?",
  );

  // -- v2-lite: Tag prepared statements ---------------------------------------

  const insertTag = db.query(
    "INSERT OR IGNORE INTO entry_tags (entry_id, tag) VALUES (?, ?)",
  );

  const deleteTags = db.query("DELETE FROM entry_tags WHERE entry_id = ?");

  const selectAllTags = db.query<{ tag: string }, []>(
    "SELECT DISTINCT tag FROM entry_tags ORDER BY tag",
  );

  const selectTagsByEntry = db.query<{ tag: string }, [string]>(
    "SELECT tag FROM entry_tags WHERE entry_id = ? ORDER BY tag",
  );

  // -- v2-lite: Connection prepared statements --------------------------------

  const insertConn = db.query(`
    INSERT OR REPLACE INTO connections (source_id, target_id, type, note, created_at)
    VALUES (?, ?, ?, ?, ?)
  `);

  const deleteConnByEntry = db.query(
    "DELETE FROM connections WHERE source_id = ? OR target_id = ?",
  );

  const selectConnOutgoing = db.query<ConnectionRow, [string]>(
    "SELECT * FROM connections WHERE source_id = ?",
  );

  const selectConnIncoming = db.query<ConnectionRow, [string]>(
    "SELECT * FROM connections WHERE target_id = ?",
  );

  const selectConnBoth = db.query<ConnectionRow, [string, string]>(
    "SELECT * FROM connections WHERE source_id = ? OR target_id = ?",
  );

  const selectConnCount = db.query<{ cnt: number }, [string, string]>(
    "SELECT COUNT(*) as cnt FROM connections WHERE source_id = ? OR target_id = ?",
  );

  // PRD 10.2: Decay connection-awareness — exclude supersedes/superseded_by
  const selectActiveConnCount = db.query<{ cnt: number }, [string, string]>(
    "SELECT COUNT(*) as cnt FROM connections WHERE (source_id = ? OR target_id = ?) AND type NOT IN ('supersedes', 'superseded_by')",
  );

  // -- v2-lite: ID helpers ------------------------------------------------------

  function parseSequentialNumber(id: string): number {
    const match = id.match(/-(\d+)$/);
    const numStr = match?.[1];
    return numStr ? Number.parseInt(numStr, 10) : 0;
  }

  return {
    async index(memory: Memory): Promise<void> {
      // Extract embedding from memory if it is attached (duck typing)
      const memoryWithEmbed = memory as Memory & { embedding?: Float32Array };
      indexMemory(memory, memoryWithEmbed.embedding);
    },

    async remove(id: string): Promise<void> {
      removeMemory(id);
    },

    async searchText(
      query: string,
      limit?: number,
      options?: { strict?: boolean },
    ): Promise<SearchResult[]> {
      const effectiveLimit = limit ?? config.hybridDefaults.limit;
      const sanitized = sanitizeFtsQuery(query);
      if (!sanitized) {
        if (options?.strict) {
          throw new FullTextQueryError(query, "nothing left to search for");
        }
        return [];
      }

      // Degrade instead of throwing — but only for a rejected MATCH expression. sanitizeFtsQuery
      // covers the parse errors we know about, and FTS5 syntax is large enough that the next
      // unhandled character would again take down searchHybrid() as a whole, so the vector search
      // never ran and the caller got nothing instead of merely fewer results. An empty FTS side is
      // a result the hybrid merge handles. Anything that is NOT a rejected query keeps
      // propagating: a broken index or a closed database is our bug, not bad user input, and
      // silently answering [] would hide it.
      let rows: FtsResultRow[];
      try {
        rows = searchFts.all(sanitized, effectiveLimit);
      } catch (error) {
        if (!isFtsQueryError(error)) throw error;
        if (options?.strict) {
          throw new FullTextQueryError(query, (error as Error).message);
        }
        console.warn(
          `[search] FTS5 rejected query ${JSON.stringify(sanitized)}, falling back to vector-only: ${
            (error as Error).message
          }`,
        );
        return [];
      }

      return rows.map((row) => ({
        memory: rowToMemory(row),
        score: -row.bm25_score, // Negate: bm25() returns negative, more negative = better
        matchType: "fts" as const,
        source: "fts5",
        storeSource: "project" as const,
      }));
    },

    async searchVector(
      vector: Float32Array,
      limit?: number,
    ): Promise<SearchResult[]> {
      const effectiveLimit = limit ?? config.hybridDefaults.limit;
      const vecRows = searchVec.all(vector, effectiveLimit);

      const results: SearchResult[] = [];
      for (const vecRow of vecRows) {
        const memRow = selectByRowid.get(vecRow.memory_rowid);
        if (memRow) {
          results.push({
            memory: rowToMemory(memRow),
            score: 1 - vecRow.distance, // cosine distance 0..2 -> similarity 1..-1
            matchType: "vector" as const,
            source: "sqlite-vec",
            storeSource: "project" as const,
          });
        }
      }
      return results;
    },

    async searchHybrid(
      query: string,
      vector: Float32Array,
      options?: Partial<HybridSearchOptions>,
    ): Promise<SearchResult[]> {
      const opts: HybridSearchOptions = {
        ...config.hybridDefaults,
        ...options,
      };

      // Fetch a larger pool to ensure we have enough after RRF merge
      const poolSize = opts.limit * 3;

      const ftsResults = await this.searchText(query, poolSize);
      const vecResults = await this.searchVector(vector, poolSize);

      // Build rank maps (1-indexed)
      const ftsRanks = new Map<
        string,
        { rank: number; result: SearchResult }
      >();
      ftsResults.forEach((r, i) => {
        ftsRanks.set(r.memory.metadata.id, { rank: i + 1, result: r });
      });

      const vecRanks = new Map<
        string,
        { rank: number; result: SearchResult }
      >();
      vecResults.forEach((r, i) => {
        vecRanks.set(r.memory.metadata.id, { rank: i + 1, result: r });
      });

      // Collect all unique memory IDs
      const allIds = new Set<string>([...ftsRanks.keys(), ...vecRanks.keys()]);

      // Fallback rank for documents missing from one result set.
      //
      // This must NOT depend on the individual list length. The vector search
      // has no notion of "no match" and fills the pool whenever enough vectors
      // are indexed, while FTS returns only matching entries -- often a single
      // one for a rare word. With a length-based fallback, "missing from FTS"
      // then scored as rank 2, almost as good as an actual FTS rank 1, and most
      // vector neighbours outranked the one exact match (8 of 15 at limit 5,
      // 135 of 150 at limit 50). The rarer the word, the deeper the hit sank.
      //
      // Both channels therefore share one fallback: just past the pool. It is
      // the correct estimate for a truncated list and the harshest penalty the
      // pool allows for an exhausted one. It can change results whenever a list
      // is shorter than the pool (for entries missing from that list); in a fully
      // embedded store, entries that match the query words can only move up.
      const missingRank = poolSize + 1;

      const now = Date.now();
      // Dynamic k: prevent score compression for small corpora.
      // poolSize/4 ≈ expected relevant results; capped at configured rrfK.
      const k = Math.max(1, Math.min(opts.rrfK, Math.floor(poolSize / 4)));

      // Pre-compute connected entry IDs for connection-proximity boost
      let connectedIds: Set<string> | null = null;
      if (opts.contextEntryId) {
        const connRows = selectConnBoth.all(
          opts.contextEntryId,
          opts.contextEntryId,
        );
        connectedIds = new Set<string>();
        for (const c of connRows) {
          if (c.source_id === opts.contextEntryId)
            connectedIds.add(c.target_id);
          else connectedIds.add(c.source_id);
        }
      }

      // Normalize boostTags for case-insensitive prefix matching
      const boostTags = opts.boostTags?.map((t) =>
        t.toLowerCase().replace(/\/+$/, ""),
      );

      const exactTests = exactWordTests(query);
      const containsQuery = (memory: Memory): boolean => {
        if (exactTests.length === 0) return false;
        const text = foldSpelling(
          `${memory.metadata.title}\n${memory.content}`,
        );
        return exactTests.every((test) => test(text));
      };

      // Entries that contain the query but are in neither pool — the regular full-text query
      // does not match every spelling, word ending or date (see exactCandidateQuery). Only
      // confirmed exact matches are added, so a search without one ranks exactly as before.
      // Rows that fail the check, and rows a filter (allowIds) would drop, are skipped, not
      // counted: up to MAX_CANDIDATE_ROWS rows are read until `poolSize` are kept — with only
      // `poolSize` rows, 40 entries with "Grund" crowded out the one with "grün". `.all()`, not
      // `.iterate()` with a break: an unfinished statement keeps its read open and locks the
      // tables for rebuild and for writers in other processes.
      const extra = new Map<string, Memory>();
      const candidateQuery = exactCandidateQuery(query);
      if (candidateQuery) {
        let rows: FtsResultRow[] = [];
        try {
          rows = searchFts.all(candidateQuery, MAX_CANDIDATE_ROWS);
        } catch (error) {
          if (!isFtsQueryError(error)) throw error;
        }
        for (const row of rows) {
          if (extra.size >= poolSize) break;
          if (allIds.has(row.id)) continue;
          if (opts.allowIds && !opts.allowIds.has(row.id)) continue;
          const memory = rowToMemory(row);
          if (containsQuery(memory)) {
            extra.set(row.id, memory);
            allIds.add(row.id);
          }
        }
      }

      const scored: Array<{
        id: string;
        score: number;
        memory: Memory;
        exact: boolean;
        extra: boolean;
      }> = [];

      for (const id of allIds) {
        const ftsEntry = ftsRanks.get(id);
        const vecEntry = vecRanks.get(id);

        const rankFts = ftsEntry ? ftsEntry.rank : missingRank;
        const rankVec = vecEntry ? vecEntry.rank : missingRank;

        const memory = (ftsEntry?.result.memory ??
          vecEntry?.result.memory ??
          extra.get(id)) as Memory;

        // RRF score
        let score =
          opts.weightFts * (1 / (k + rankFts)) +
          opts.weightVector * (1 / (k + rankVec));

        // Recency boost
        const daysSinceUpdate =
          (now - memory.metadata.updatedAt) / (1000 * 60 * 60 * 24);
        const recencyFactor = 1 / (1 + daysSinceUpdate / 365);
        score += opts.weightRecency * recencyFactor;

        // Type-based weight: boost high-value types, penalize low-value
        const typeWeight = TYPE_WEIGHT[memory.metadata.type] ?? 1.0;
        score *= typeWeight;

        // Tag-overlap boost: 10% per matching tag (hierarchical prefix match)
        if (boostTags && boostTags.length > 0) {
          const entryTags = memory.metadata.tags;
          let tagOverlap = 0;
          for (const bt of boostTags) {
            for (const et of entryTags) {
              const etNorm = et.toLowerCase();
              if (etNorm === bt || etNorm.startsWith(`${bt}/`)) {
                tagOverlap++;
                break;
              }
            }
          }
          if (tagOverlap > 0) {
            score *= 1 + 0.1 * tagOverlap;
          }
        }

        // Connection-proximity boost: 15% for entries connected to context
        if (connectedIds?.has(id)) {
          score *= 1.15;
        }

        scored.push({
          id,
          score,
          memory,
          exact: containsQuery(memory),
          extra: extra.has(id),
        });
      }

      // Sort by score descending
      scored.sort((a, b) => b.score - a.score);

      // Min-Max normalization: remap RRF scores to 0–1 range
      // so that minScore filtering becomes meaningful. The scale comes from the two pools only:
      // the extra exact-match candidates are placed on it (clamped), they do not move it — the
      // entries the search has always returned keep their scores.
      const pool = scored.filter((s) => !s.extra);
      const scale = pool.length > 0 ? pool : scored;
      const top = scale[0]?.score ?? 0;
      const bottom = scale[scale.length - 1]?.score ?? 0;
      const range = top - bottom;
      for (const s of scored) {
        const normalised =
          range > 0 ? (s.score - bottom) / range : s.score >= top ? 1 : 0;
        s.score = Math.min(1, Math.max(0, normalised));
      }

      // Exact matches first. An entry whose title or text contains every query word literally
      // (foldSpelling on both sides, so case and ä/ae do not matter; see WHOLE_WORD_MAX_LENGTH for
      // short words) comes before every entry that does not, whatever the scores say.
      //
      // The scores alone cannot do this. The vector search has no notion of "contains the word",
      // and with weightVector above weightFts a close neighbour without the word regularly beat
      // the entries that had it, with the best score of the search.
      //
      // - Within each group the order stays the hybrid one: the sort is stable and runs on the
      //   list already sorted by score.
      // - An exact match is kept even below minScore; the normalised score says nothing about
      //   whether the word is there, and a literal hit filtered out as "irrelevant" is the bug.
      //   For every other entry minScore works as before, on the same normalised score.
      // - The score is left as it was, so it no longer falls strictly down the list: an exact
      //   match can score lower than a non-exact one below it. `exactMatch` says which group an
      //   entry is in, and callers that merge lists sort by it first (mergeSearchResults).
      // - Candidates are the two pools plus the exact matches the candidate query found. An entry
      //   that has the word only inside a longer word ("Wochenkontingent") is a candidate only
      //   if the vector search brings it in.
      // - `allowIds` (tag and connection filters) applies before the sort and the limit. After
      //   them, entries outside the filter take places that entries inside it should have — with
      //   exact matches moved up, often all of them.
      const allowIds = opts.allowIds;
      return scored
        .filter((s) => s.exact || s.score >= opts.minScore)
        .filter((s) => !allowIds || allowIds.has(s.id))
        .sort((a, b) => Number(b.exact) - Number(a.exact))
        .slice(0, opts.limit)
        .map((s) => ({
          memory: s.memory,
          score: s.score,
          matchType: "hybrid" as const,
          source: "hybrid-rrf",
          storeSource: "project" as const,
          exactMatch: s.exact,
        }));
    },

    async rebuild(): Promise<IndexStats> {
      // Get all existing memories before dropping tables
      const allMemories = selectAll.all();

      // Drop and recreate FTS (standalone, no triggers)
      db.run("DROP TABLE IF EXISTS memories_fts");
      db.run(`
        CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
          content,
          tokenize='unicode61'
        )
      `);

      // Drop any legacy triggers from older schema versions
      db.run("DROP TRIGGER IF EXISTS memories_ai");
      db.run("DROP TRIGGER IF EXISTS memories_ad");
      db.run("DROP TRIGGER IF EXISTS memories_au");

      // Re-populate FTS from all memories with preprocessed content + title
      for (const row of allMemories) {
        db.run("INSERT INTO memories_fts(rowid, content) VALUES (?, ?)", [
          row.rowid,
          preprocessForFts(row.content, row.title ?? undefined),
        ]);
      }

      // Drop and recreate vec table
      db.run("DROP TABLE IF EXISTS memories_vec");
      db.run(`
        CREATE VIRTUAL TABLE IF NOT EXISTS memories_vec USING vec0(
          memory_rowid INTEGER PRIMARY KEY,
          embedding float[${config.embeddingDimensions}]
        )
      `);

      // Note: embeddings cannot be rebuilt from stored data alone
      // (would need re-embedding). Total embeddings will be 0 after rebuild.

      const docCount = countDocuments.get();
      return {
        totalDocuments: docCount?.cnt ?? 0,
        totalEmbeddings: 0,
        lastRebuilt: Date.now(),
      };
    },

    close(): void {
      db.close();
    },

    // -- v2-lite: Knowledge operations ----------------------------------------

    async indexKnowledge(
      entry: Omit<KnowledgeEntry, "connections">,
    ): Promise<void> {
      insertKnowledge.run(
        entry.id,
        entry.title,
        entry.type,
        entry.filePath,
        entry.createdAt,
        entry.updatedAt,
        entry.lastAccessed ?? null,
        entry.accessCount,
      );
    },

    async removeKnowledge(id: string): Promise<void> {
      deleteTags.run(id);
      deleteConnByEntry.run(id, id);
      deleteKnowledge.run(id);
    },

    async getKnowledgeById(id: string): Promise<KnowledgeEntry | null> {
      const row = selectKnowledge.get(id);
      if (!row) return null;

      const tags = selectTagsByEntry.all(id).map((r) => r.tag);
      const connRows = selectConnOutgoing.all(id);
      const connections: Connection[] = connRows.map((c) => ({
        target: c.target_id,
        type: c.type as Connection["type"],
        note: c.note ?? undefined,
      }));

      return {
        id: row.id,
        title: row.title,
        type: row.type as KnowledgeType,
        filePath: row.file_path,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        lastAccessed: row.last_accessed ?? undefined,
        accessCount: row.access_count,
        tags,
        connections,
      };
    },

    async getNextSequentialId(type: KnowledgeType | string): Promise<string> {
      const prefix = getIdPrefix(type);
      const row = selectMaxIdForType.get(type);

      if (!row?.max_id) {
        return `${prefix}-001`;
      }

      const currentMax = parseSequentialNumber(row.max_id);
      const next = currentMax + 1;
      return `${prefix}-${String(next).padStart(3, "0")}`;
    },

    // -- v2-lite: Tag operations ----------------------------------------------

    async insertTags(entryId: string, tags: string[]): Promise<void> {
      for (const tag of tags) {
        insertTag.run(entryId, tag.toLowerCase());
      }
    },

    async removeTags(entryId: string): Promise<void> {
      deleteTags.run(entryId);
    },

    async getExistingTags(): Promise<string[]> {
      return selectAllTags.all().map((r) => r.tag);
    },

    async getTagsByEntryId(entryId: string): Promise<string[]> {
      return selectTagsByEntry.all(entryId).map((r) => r.tag);
    },

    // -- v2-lite: Connection operations ---------------------------------------

    async insertConnection(
      sourceId: string,
      targetId: string,
      type: ConnectionType | InverseConnectionType,
      note?: string,
    ): Promise<void> {
      const now = new Date().toISOString();
      insertConn.run(sourceId, targetId, type, note ?? null, now);
    },

    async removeConnections(entryId: string): Promise<void> {
      deleteConnByEntry.run(entryId, entryId);
    },

    async getConnections(
      id: string,
      direction: "outgoing" | "incoming" | "both",
      types?: ConnectionType[],
    ): Promise<ConnectionRow[]> {
      let rows: ConnectionRow[];
      switch (direction) {
        case "outgoing":
          rows = selectConnOutgoing.all(id);
          break;
        case "incoming":
          rows = selectConnIncoming.all(id);
          break;
        case "both":
          rows = selectConnBoth.all(id, id);
          break;
      }

      if (types && types.length > 0) {
        const typeSet = new Set<string>(types);
        rows = rows.filter((r) => typeSet.has(r.type));
      }

      return rows;
    },

    async getConnectionCount(id: string): Promise<number> {
      const row = selectConnCount.get(id, id);
      return row?.cnt ?? 0;
    },

    async getActiveConnectionCount(id: string): Promise<number> {
      const row = selectActiveConnCount.get(id, id);
      return row?.cnt ?? 0;
    },

    async getEntriesByTags(tags: string[]): Promise<string[]> {
      if (tags.length === 0) return [];

      // Build query with hierarchical LIKE matching per tag
      // Each tag "tech/ai" matches exact "tech/ai" or prefix "tech/ai/%"
      const conditions = tags.map(() => "(tag = ? OR tag LIKE ? ESCAPE '\\')");
      const params: string[] = [];
      for (const tag of tags) {
        const normalized = tag.toLowerCase().replace(/\/+$/, "");
        params.push(normalized);
        params.push(`${normalized}/%`);
      }

      const sql = `SELECT DISTINCT entry_id FROM entry_tags WHERE ${conditions.join(" OR ")}`;
      const rows = db.query<{ entry_id: string }, string[]>(sql).all(...params);
      return rows.map((r) => r.entry_id);
    },

    async getConnectedEntryIds(id: string): Promise<string[]> {
      const rows = selectConnBoth.all(id, id);
      const ids = new Set<string>();
      for (const row of rows) {
        if (row.source_id === id) ids.add(row.target_id);
        else ids.add(row.source_id);
      }
      return [...ids];
    },

    async updateAccessTracking(id: string): Promise<void> {
      const now = new Date().toISOString();
      db.run(
        "UPDATE knowledge SET last_accessed = ?, access_count = access_count + 1 WHERE id = ?",
        [now, id],
      );
    },

    resetAll(): void {
      // Disable FK enforcement during the wipe so DELETE FROM knowledge does NOT
      // cascade-delete child rows. rebuild-index re-inserts the same knowledge.id
      // values (read from frontmatter) right after, restoring valid FK targets.
      // This preserves any FK-child rows (e.g. extension <ext>_meta tables) across
      // a rebuild; the orchestrator's rebuildIndex prunes rows orphaned by a
      // deleted .md afterward. (Pragma is connection-scoped and cannot change
      // inside a txn; resetAll runs as bare statements, so the toggle is honored.)
      db.run("PRAGMA foreign_keys = OFF");
      try {
        // Clear regular tables
        db.run("DELETE FROM connections");
        db.run("DELETE FROM entry_tags");
        db.run("DELETE FROM knowledge");

        // Clear vec table
        db.run("DELETE FROM memories_vec");

        // Clear FTS (standalone table, no triggers)
        db.run("DELETE FROM memories_fts");

        // Clear memories
        db.run("DELETE FROM memories");
      } finally {
        db.run("PRAGMA foreign_keys = ON");
      }
    },

    async getAllKnowledgeEntries(): Promise<KnowledgeEntry[]> {
      const rows = db
        .query<
          {
            id: string;
            title: string;
            type: string;
            file_path: string;
            created_at: string;
            updated_at: string;
            last_accessed: string | null;
            access_count: number;
          },
          []
        >("SELECT * FROM knowledge")
        .all();

      const entries: KnowledgeEntry[] = [];
      for (const row of rows) {
        const tags = selectTagsByEntry.all(row.id).map((r) => r.tag);
        const connRows = selectConnOutgoing.all(row.id);
        const connections: Connection[] = connRows.map((c) => ({
          target: c.target_id,
          type: c.type as Connection["type"],
          note: c.note ?? undefined,
        }));
        entries.push({
          id: row.id,
          title: row.title,
          type: row.type as KnowledgeType,
          filePath: row.file_path,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
          lastAccessed: row.last_accessed ?? undefined,
          accessCount: row.access_count,
          tags,
          connections,
        });
      }
      return entries;
    },

    extensionDb(): ExtensionDB {
      // Scoped wrapper over this store's connection (C4). Reuses the SAME `db`
      // where foreign_keys=ON / WAL / setCustomSQLite already hold, so extension
      // tables' ON DELETE CASCADE fires on memory_forget. One-off prepared
      // statements via db.query; params spread positionally.
      return {
        run(sql: string, params: unknown[] = []): void {
          db.query(sql).run(...(params as never[]));
        },
        get<T>(sql: string, params: unknown[] = []): T | undefined {
          return (db.query(sql).get(...(params as never[])) as T) ?? undefined;
        },
        all<T>(sql: string, params: unknown[] = []): T[] {
          return db.query(sql).all(...(params as never[])) as T[];
        },
      };
    },
  };
}
