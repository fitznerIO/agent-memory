import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { createMemorySystem } from "../../src/index.ts";
import { cleanupTempDir, createTempDir } from "../helpers/fixtures.ts";

const CLI = join(import.meta.dir, "..", "..", "src", "cli.ts");
const TEST_TIMEOUT = 120_000;

describe("decay only proposes archive candidates", () => {
  let project: string;
  let baseDir: string;

  function openStore() {
    return createMemorySystem({
      baseDir,
      sqlitePath: join(baseDir, ".index", "search.sqlite"),
    });
  }

  beforeAll(async () => {
    project = await createTempDir();
    baseDir = join(project, ".agent-memory");
    const writer = openStore();
    await writer.start();
    try {
      // Unconnected entries qualify immediately with maxAgeDays set to zero.
      for (const title of ["Beacon", "Lantern"]) {
        await writer.memoryStore({
          title,
          type: "decision",
          content: `The ${title} uses a glass prism.`,
        });
      }
    } finally {
      await writer.stop();
    }
  }, TEST_TIMEOUT);

  afterAll(async () => {
    await cleanupTempDir(project);
  }, TEST_TIMEOUT);

  function snapshot() {
    // Flush CLI writes from the WAL into the index before comparing bytes.
    for (const file of readdirSync(baseDir, { recursive: true, encoding: "utf8" })) {
      if (!file.endsWith(".sqlite")) continue;
      const db = new Database(join(baseDir, file));
      try {
        db.run("PRAGMA wal_checkpoint(TRUNCATE)");
      } finally {
        db.close();
      }
    }

    const files = new Map<string, Buffer>();
    for (const entry of readdirSync(baseDir, {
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
      files.set(relative(baseDir, path), readFileSync(path));
    }
    expect(files.has(".index/search.sqlite")).toBe(true);
    return files;
  }

  function cli(...args: string[]) {
    const result = Bun.spawnSync([
      "bun",
      CLI,
      ...args,
      "--project-dir",
      project,
      "--no-global",
    ]);
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    return JSON.parse(result.stdout.toString());
  }

  function decay() {
    const output = cli("decay", "--max-age", "0");
    expect(output.candidates).toContainEqual(
      expect.objectContaining({ status: "archive_candidate" }),
    );
    return output;
  }

  test(
    "CLI and API list candidates without changing any store bytes",
    async () => {
      const before = snapshot();
      decay();
      expect(snapshot()).toEqual(before);
      const system = openStore();
      await system.start();
      try {
        const output = await system.getArchiveCandidates({ maxAgeDays: 0 });
        expect(
          output.candidates.some(
            (entry) => entry.status === "archive_candidate",
          ),
        ).toBe(true);
      } finally {
        await system.stop();
      }
      expect(snapshot()).toEqual(before);
    },
    TEST_TIMEOUT,
  );

  test(
    "an ordinary search leaves decay output unchanged",
    () => {
      const before = decay();
      const search = cli("search", "--query", "prism");
      expect(search.results.length).toBeGreaterThan(0);
      expect(decay()).toEqual(before);
    },
    TEST_TIMEOUT,
  );
});
