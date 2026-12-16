import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { createMemorySystem } from "../../src/index.ts";
import type { MemorySystem } from "../../src/index.ts";
import { cleanupTempDir, createTempDir } from "../helpers/fixtures.ts";

const TEST_TIMEOUT = 120_000;

describe("rebuild-index batching guard (#15)", () => {
  let tempDir: string;
  let system: MemorySystem;

  beforeAll(async () => {
    tempDir = await createTempDir();
    system = createMemorySystem({
      baseDir: tempDir,
      sqlitePath: join(tempDir, ".index", "search.sqlite"),
    });
    await system.start();
  }, TEST_TIMEOUT);

  afterAll(async () => {
    try {
      await system.stop();
    } finally {
      await cleanupTempDir(tempDir);
    }
  }, TEST_TIMEOUT);

  test(
    "search ids and scores stay identical after rebuild",
    async () => {
      for (const [title, content] of [
        ["Orchid deployment", "The orchid service runs on the edge server."],
        ["Copper backup", "Copper archives are copied to cold storage nightly."],
        ["Harbour alert", "The harbour alert checks incoming weather reports."],
      ] as const) {
        await system.memoryStore({
          title,
          type: "decision",
          content,
          tags: ["test/rebuild"],
        });
      }

      const queries = await Promise.all([
        system.embedding.embed("orchid edge"),
        system.embedding.embed("copper storage"),
      ]);
      const snapshot = async (vector: Float32Array) => {
        const output = await system.searchIndex.searchVector(vector, 10);
        return output.map(({ memory, score }) => ({
          id: memory.metadata.id,
          score,
        }));
      };

      const before = await Promise.all(
        queries.map(({ vector }) => snapshot(vector)),
      );
      await system.rebuildIndex();
      const after = await Promise.all(
        queries.map(({ vector }) => snapshot(vector)),
      );

      expect(after).toEqual(before);
    },
    TEST_TIMEOUT,
  );
});
