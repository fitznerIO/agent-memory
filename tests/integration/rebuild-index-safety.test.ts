import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { createMemorySystem } from "../../src/index.ts";
import type { MemorySystem } from "../../src/index.ts";
import { cleanupTempDir, createTempDir } from "../helpers/fixtures.ts";

const TEST_TIMEOUT = 180_000;

// Review von #39: rebuild-index bettet seit #15 alles in einem Batch ein. Der alte Index muss bis
// dahin stehen bleiben (Abbruch oder paralleles forget während des Einbettens).
describe("rebuild-index keeps a usable index (#39 review)", () => {
  let dir: string;
  let system: MemorySystem;

  beforeAll(async () => {
    dir = await createTempDir();
    system = createMemorySystem({
      baseDir: dir,
      sqlitePath: join(dir, ".index", "search.sqlite"),
    });
    await system.start();
    await system.memoryStore({
      title: "Harbor crane",
      type: "decision",
      content: "The harbor crane lifts containers at night.",
    });
    await system.memoryStore({
      title: "Quarry road",
      type: "decision",
      content: "The quarry road closes in winter.",
    });
  }, TEST_TIMEOUT);

  afterAll(async () => {
    await system?.stop();
    await cleanupTempDir(dir);
  }, TEST_TIMEOUT);

  test(
    "the old index stays complete while the contents are embedded",
    async () => {
      const engine = system.embedding;
      const original = engine.embedBatch.bind(engine);
      let seenWhileEmbedding = -1;
      engine.embedBatch = async (texts) => {
        seenWhileEmbedding = (await system.searchIndex.getAllKnowledgeEntries())
          .length;
        return original(texts);
      };
      try {
        await system.rebuildIndex();
      } finally {
        engine.embedBatch = original;
      }
      expect(seenWhileEmbedding).toBe(2);
      expect((await system.searchIndex.getAllKnowledgeEntries()).length).toBe(
        2,
      );
    },
    TEST_TIMEOUT,
  );
});
