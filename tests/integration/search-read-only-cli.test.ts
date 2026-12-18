import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { createMemorySystem } from "../../src/index.ts";
import type { MemorySearchOutput } from "../../src/shared/types.ts";
import { cleanupTempDir, createTempDir } from "../helpers/fixtures.ts";

const CLI = join(import.meta.dir, "..", "..", "src", "cli.ts");
const TEST_TIMEOUT = 120_000;
const query = "prism";

function snapshot(dir: string) {
  // Flush CLI writes from the WAL into the index before comparing bytes.
  for (const file of readdirSync(dir, { recursive: true, encoding: "utf8" })) {
    if (!file.endsWith(".sqlite")) continue;
    const db = new Database(join(dir, file));
    try {
      db.run("PRAGMA wal_checkpoint(TRUNCATE)");
    } finally {
      db.close();
    }
  }

  const files = new Map<string, Buffer>();
  for (const entry of readdirSync(dir, {
    recursive: true,
    withFileTypes: true,
  })) {
    if (entry.isDirectory()) continue;
    // SQLite rebuilds the shared-memory WAL index on open.
    if (entry.name.endsWith("-shm")) continue;
    const path = join(entry.parentPath, entry.name);
    if (entry.name.endsWith("-wal")) {
      expect(statSync(path).size, path).toBe(0);
      continue;
    }
    files.set(relative(dir, path), readFileSync(path));
  }
  expect(files.has(".index/search.sqlite")).toBe(true);
  return files;
}

describe("CLI search", () => {
  let project: string;
  let projectDir: string;
  let globalDir: string;

  function cli(...args: string[]) {
    const result = Bun.spawnSync([
      "bun",
      CLI,
      ...args,
      "--project-dir",
      project,
      "--global-dir",
      globalDir,
    ]);
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    return result.stdout.toString();
  }

  function search(...args: string[]) {
    const { results }: MemorySearchOutput = JSON.parse(cli("search", ...args));
    expect(results.some((hit) => hit.storeSource === "project")).toBe(true);
    expect(results.some((hit) => hit.storeSource === "global")).toBe(true);
    return results;
  }

  beforeAll(async () => {
    project = await createTempDir();
    projectDir = join(project, ".agent-memory");
    globalDir = await createTempDir();
    for (const [baseDir, titles] of [
      [projectDir, ["Beacon"]],
      [globalDir, ["Lantern", "Telescope"]],
    ] as const) {
      const writer = createMemorySystem({
        baseDir,
        sqlitePath: join(baseDir, ".index", "search.sqlite"),
      });
      await writer.start();
      try {
        for (const title of titles) {
          await writer.memoryStore({
            title,
            type: "decision",
            content: `The ${title} uses a glass prism.`,
          });
        }
      } finally {
        await writer.stop();
      }
    }
  }, TEST_TIMEOUT);

  afterAll(async () => {
    await cleanupTempDir(project);
    await cleanupTempDir(globalDir);
  }, TEST_TIMEOUT);

  test(
    "query, filter and limited searches preserve every store byte",
    async () => {
      const initialCounts = await counts();
      const before = [snapshot(projectDir), snapshot(globalDir)];
      search("--query", query);
      search("--type", "decision");
      expect(
        JSON.parse(cli("search", "--query", query, "--limit", "1")).results,
      ).toHaveLength(1);
      const after = [snapshot(projectDir), snapshot(globalDir)];
      for (const [i, files] of before.entries()) {
        const current = after[i];
        if (!current) throw new Error("Missing store snapshot");
        expect([...current.keys()].sort()).toEqual([...files.keys()].sort());
        // Compare the main index before any remaining SQLite sidecars.
        for (const [path, bytes] of [...files].sort(([a], [b]) =>
          a.localeCompare(b),
        )) {
          expect(current.get(path)?.equals(bytes), path).toBe(true);
        }
      }
      // Also catch writes still held in a WAL at snapshot time.
      expect(await counts()).toEqual(initialCounts);
    },
    TEST_TIMEOUT,
  );

  async function counts() {
    const system = createMemorySystem({
      baseDir: projectDir,
      sqlitePath: join(projectDir, ".index", "search.sqlite"),
      globalDir,
      globalSqlitePath: join(globalDir, ".index", "search.sqlite"),
    });
    await system.start();
    try {
      const values = new Map<string, number>();
      for (const [source, index] of [
        ["project", system.searchIndex],
        ["global", system.globalSearchIndex],
      ] as const) {
        if (!index) throw new Error("Missing global index");
        for (const { id } of await index.getAllKnowledgeEntries()) {
          const entry = await index.getKnowledgeById(id);
          if (!entry) throw new Error(`Missing ${source} entry ${id}`);
          values.set(`${source}/${id}`, entry.accessCount);
        }
      }
      return values;
    } finally {
      await system.stop();
    }
  }

  test(
    "--track increments only returned hits in their own stores",
    async () => {
      const expected = await counts();
      for (const hit of search("--query", query, "--track")) {
        const key = `${hit.storeSource}/${hit.id}`;
        const count = expected.get(key);
        if (count === undefined) throw new Error(`Unexpected hit ${key}`);
        expected.set(key, count + 1);
      }
      expect(await counts()).toEqual(expected);
    },
    TEST_TIMEOUT,
  );

  test(
    "search help mentions --track",
    () => {
      expect(cli("help")).toContain("--track");
    },
    TEST_TIMEOUT,
  );
  test(
    "--help mentions --track",
    () => {
      expect(cli("--help")).toContain("--track");
    },
    TEST_TIMEOUT,
  );

  // -h gibt die Hilfe aus, bevor ein Store geöffnet wird: in einem leeren Ordner entsteht nichts.
  test(
    "-h prints the help without creating a store",
    async () => {
      const empty = await createTempDir();
      try {
        const result = Bun.spawnSync([
          "bun",
          CLI,
          "-h",
          "--project-dir",
          empty,
        ]);
        expect(result.exitCode, result.stderr.toString()).toBe(0);
        expect(result.stdout.toString()).toContain("--track");
        expect(existsSync(join(empty, ".agent-memory"))).toBe(false);
      } finally {
        await cleanupTempDir(empty);
      }
    },
    TEST_TIMEOUT,
  );
});
