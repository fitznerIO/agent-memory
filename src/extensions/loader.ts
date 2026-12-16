import {
  type KnowledgeTypeDecl,
  isKnowledgeType,
  registerKnowledgeType,
} from "../shared/knowledge-types.ts";
import type { ExtensionDB } from "../shared/types.ts";
import {
  EXTENSIONS_TABLE_SQL,
  type Extension,
  type ExtensionContext,
  type ExtensionTool,
  type Logger,
  type MemoryAPI,
  type RegisteredExtension,
  migrateExtensionsTable,
} from "./types.ts";

/** A loaded, installed extension: its definition, tools, and live context. */
export interface LoadedExtension {
  extension: Extension;
  tools: ExtensionTool[];
  context: ExtensionContext;
}

export interface LoadExtensionsOptions {
  /** Scoped DB accessor on the project store's connection (C4). */
  db: ExtensionDB;
  /** Absolute path to the project store directory. */
  memoryPath: string;
  /** Core facade extensions reach the orchestrator through (C3/§4.1). */
  memory: MemoryAPI;
  /** All extensions known to this build (registry.ts AVAILABLE_EXTENSIONS). */
  available: Extension[];
  /** Optional logger; defaults to a console logger. */
  log?: Logger;
}

const defaultLogger: Logger = {
  info: (m) => console.error(`[ext] ${m}`),
  warn: (m) => console.error(`[ext] WARN ${m}`),
  error: (m) => console.error(`[ext] ERROR ${m}`),
};

/** SQLite refused a write because another connection holds the lock. */
function isBusy(error: unknown): boolean {
  const e = error as { code?: string; message?: string };
  return (
    e?.code === "SQLITE_BUSY" ||
    /database is locked/i.test(String(e?.message ?? ""))
  );
}

/**
 * Startup discovery + loading of installed extensions (§6.1).
 *
 * Only extensions present in BOTH the `extensions` registry table (installed)
 * AND the `available` array are loaded — no auto-install. For each:
 *   1. register its knowledgeTypes (BEFORE any tool can fire — §8.4.1)
 *   2. on version mismatch, run onMigrate then bump the registry version
 *   3. run onStartup
 *   4. collect its tools
 */
export async function loadExtensions(
  opts: LoadExtensionsOptions,
): Promise<LoadedExtension[]> {
  const { db, memoryPath, memory, available } = opts;
  const log = opts.log ?? defaultLogger;

  // Ensure the registry table exists (§5.1). Idempotent.
  db.run(EXTENSIONS_TABLE_SQL);
  // Migration und Nachtragen der Typen sind Schreibzugriffe. Hält gerade ein anderer Prozess die
  // Schreibsperre, holt ein späterer Start sie nach, statt auch einen lesenden Befehl scheitern zu
  // lassen ("database is locked": der Index setzt kein busy_timeout).
  let typesColumn = true;
  try {
    migrateExtensionsTable(db);
  } catch (error) {
    if (!isBusy(error)) throw error;
    typesColumn = false;
  }

  const registered = db.all<RegisteredExtension>("SELECT * FROM extensions");
  const loaded: LoadedExtension[] = [];

  for (const ext of available) {
    const row = registered.find((r) => r.name === ext.name);
    if (!row) continue; // available but not installed → skip (no auto-install)

    const ctx: ExtensionContext = { db, memory, memoryPath, log };

    // 1. Register knowledge types before any tool can fire. Skip own types
    //    already registered (re-startup); a cross-extension collision throws.
    for (const kt of ext.knowledgeTypes ?? []) {
      if (!isKnowledgeType(kt.type)) registerKnowledgeType(kt);
    }

    // 2. Version mismatch → migrate, then bump the registry version (after the
    //    migration succeeds, so a crash mid-migration doesn't claim the new
    //    version over old schema). Real migration machinery is a later concern;
    //    onMigrate is an optional hook today.
    if (row.version !== ext.version) {
      if (ext.onMigrate) {
        await ext.onMigrate(ctx, {
          fromVersion: row.version,
          toVersion: ext.version,
        });
      }
      db.run("UPDATE extensions SET version = ? WHERE name = ?", [
        ext.version,
        ext.name,
      ]);
    }

    // 3. onStartup hook.
    if (ext.onStartup) await ext.onStartup(ctx);

    // 4. Collect tools.
    loaded.push({ extension: ext, tools: ext.tools, context: ctx });

    // 5. Keep the declared types in the registry current (also fills rows from before the column).
    //    Only when they changed: a write on every start fails with "database is locked" while
    //    another process writes, and read-only commands would fail with it.
    const declared = JSON.stringify(ext.knowledgeTypes ?? []);
    if (typesColumn && row.knowledge_types !== declared) {
      try {
        db.run("UPDATE extensions SET knowledge_types = ? WHERE name = ?", [
          declared,
          ext.name,
        ]);
      } catch (error) {
        if (!isBusy(error)) throw error;
      }
    }
  }

  // Installiert, aber in diesem Prozess nicht geladen (private Erweiterung, normales CLI): nur
  // ihre Typen registrieren, keine Tools. Sonst hielte forget "log-001" für Text und träfe die
  // Einträge, die es zitieren, und rebuild-index kennte ihre Einträge nicht.
  for (const row of registered) {
    if (available.some((ext) => ext.name === row.name)) continue;
    let decls: KnowledgeTypeDecl[] = [];
    try {
      decls = JSON.parse(row.knowledge_types ?? "[]");
    } catch {
      log.warn(
        `Extension '${row.name}': unreadable knowledge_types in the registry`,
      );
    }
    for (const kt of decls) {
      if (isKnowledgeType(kt.type)) continue;
      try {
        registerKnowledgeType(kt);
      } catch (error) {
        log.warn(
          `Extension '${row.name}' is not loaded; its type '${kt.type}' was not registered: ${(error as Error).message}`,
        );
      }
    }
  }

  return loaded;
}
