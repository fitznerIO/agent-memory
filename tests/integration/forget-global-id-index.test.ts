import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createMemorySystem } from "../../src/index.ts";
import type { MemorySystem } from "../../src/index.ts";
import { cleanupTempDir, createTempDir } from "../helpers/fixtures.ts";

const TEST_TIMEOUT = 180_000;

// Convergence-Loop zu #40: Die Sperre darf nicht "offen" ausfallen. Kann die globale Datei nicht
// gelesen oder nicht per Dateiname gefunden werden, listet der globale Suchindex den Eintrag
// trotzdem — search zeigt ihn also, und forget darf den Projekteintrag nicht löschen.
describe("forget(): the global-id guard also asks the global search index", () => {
  let dir: string;
  let system: MemorySystem;
  let projectFile: string;
  let globalFile: string;

  beforeEach(async () => {
    dir = await createTempDir();
    const projectMemory = join(dir, "project", ".agent-memory");
    const globalMemory = join(dir, "global");
    const seed = async (baseDir: string, title: string, content: string) => {
      const s = createMemorySystem({
        baseDir,
        sqlitePath: join(baseDir, ".index", "search.sqlite"),
      });
      await s.start();
      const r = await s.memoryStore({ type: "decision", title, content });
      await s.stop();
      return join(baseDir, r.file_path);
    };
    projectFile = await seed(
      projectMemory,
      "Lighthouse lamp",
      "The lamp uses a prism.",
    );
    globalFile = await seed(
      globalMemory,
      "Granite quarry",
      "The quarry is closed.",
    );
    system = createMemorySystem({
      baseDir: projectMemory,
      sqlitePath: join(projectMemory, ".index", "search.sqlite"),
      globalDir: globalMemory,
      globalSqlitePath: join(globalMemory, ".index", "search.sqlite"),
    });
    await system.start();
  }, TEST_TIMEOUT);

  afterEach(async () => {
    try {
      chmodSync(globalFile, 0o644);
    } catch {}
    await system?.stop();
    await cleanupTempDir(dir);
  }, TEST_TIMEOUT);

  const expectRefusal = async () => {
    const result = await system.forget({
      query: "dec-001",
      scope: "entry",
      confirm: true,
    });
    expect(result.success).toBe(false);
    expect(result.forgotten).toEqual([]);
    // Genau ein Titel, aus der Datei oder ersatzweise aus dem Index — kein Pfad, keine Dublette.
    expect(result.message).toContain('global store ("Granite quarry")');
    expect(existsSync(projectFile)).toBe(true);
  };

  test(
    "global file with broken frontmatter",
    async () => {
      writeFileSync(
        globalFile,
        "---\nid: dec-001\ntags: [unclosed\n---\n\nThe quarry is closed.",
      );
      await expectRefusal();
    },
    TEST_TIMEOUT,
  );

  test(
    "global file renamed (same id inside)",
    async () => {
      renameSync(globalFile, join(globalFile, "..", "granite.md"));
      globalFile = join(globalFile, "..", "granite.md");
      await expectRefusal();
    },
    TEST_TIMEOUT,
  );

  test(
    "global file renamed, id prefix kept",
    async () => {
      const renamed = join(globalFile, "..", "dec-001-granite-renamed.md");
      renameSync(globalFile, renamed);
      globalFile = renamed;
      await expectRefusal();
    },
    TEST_TIMEOUT,
  );

  test(
    "global file not readable",
    async () => {
      chmodSync(globalFile, 0o000);
      await expectRefusal();
    },
    TEST_TIMEOUT,
  );
});
