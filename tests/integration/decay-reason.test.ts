import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { createMemorySystem } from "../../src/index.ts";
import type { MemorySystem } from "../../src/index.ts";
import { cleanupTempDir, createTempDir } from "../helpers/fixtures.ts";

const TEST_TIMEOUT = 120_000;

// Convergence-Loop zu #41: Seit nur noch read zählt, landen neue Einträge wegen zu weniger Lesezugriffe
// auf der Liste. Der Grund muss das sagen, nicht "Not accessed for 0 days".
describe("decay reason names why an entry is listed", () => {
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
      type: "note",
      title: "Fresh note",
      content: "Fresh.",
    });
  }, TEST_TIMEOUT);

  afterAll(async () => {
    await system?.stop();
    await cleanupTempDir(dir);
  }, TEST_TIMEOUT);

  test("a fresh, rarely read entry: the reason is the read count", async () => {
    const result = await system.getArchiveCandidates({
      maxAgeDays: 90,
      minAccessCount: 2,
    });
    const entry = result.candidates.find((c) => c.title === "Fresh note");
    expect(entry?.reason).toBe("Read 0 times (fewer than 2)");
  });

  test("an old entry: the reason is the age", async () => {
    const result = await system.getArchiveCandidates({
      maxAgeDays: 0,
      minAccessCount: 0,
    });
    const entry = result.candidates.find((c) => c.title === "Fresh note");
    expect(entry?.reason).toMatch(/^Not read for \d+ days \(more than 0\)$/);
  });
});
