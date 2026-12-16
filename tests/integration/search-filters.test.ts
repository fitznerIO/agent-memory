import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createMemorySystem } from "../../src/index.ts";
import type { MemorySystem } from "../../src/index.ts";
import { parseMarkdown, serializeMarkdown } from "../../src/shared/markdown.ts";
import { cleanupTempDir, createTempDir } from "../helpers/fixtures.ts";

const TEST_TIMEOUT = 120_000;

describe("search with type, date, and sort filters", () => {
  let tempDir: string;
  let system: MemorySystem;

  async function storeAt(
    title: string,
    type:
      | "decision"
      | "incident"
      | "entity"
      | "pattern"
      | "workflow"
      | "note"
      | "session",
    created: string,
    tags: string[],
  ) {
    const stored = await system.memoryStore({
      title,
      type,
      content: `${title} contains the shared filterneedle search term.`,
      tags: ["catalog", ...tags],
    });
    const path = join(tempDir, stored.file_path);
    const document = parseMarkdown(await readFile(path, "utf8"));
    document.frontmatter.created = created;
    document.frontmatter.updated = created;
    await writeFile(path, serializeMarkdown(document));
    return stored.id;
  }

  beforeAll(async () => {
    tempDir = await createTempDir();
    system = createMemorySystem({
      baseDir: tempDir,
      sqlitePath: join(tempDir, ".index", "search.sqlite"),
    });
    await system.start();

    await storeAt("Old architecture decision", "decision", "2026-11-30", [
      "tech/ai",
    ]);
    await storeAt("Release decision", "decision", "2026-12-01", ["release"]);
    await storeAt("AI architecture decision", "decision", "2026-12-03", [
      "tech/ai",
    ]);
    await storeAt("Service interruption", "incident", "2026-12-02", [
      "tech/infrastructure",
    ]);
    await storeAt("First daily plan", "session", "2026-12-01", ["tagesplan"]);
    await storeAt("Second daily plan", "session", "2026-12-03", ["tagesplan"]);
    await storeAt("Third daily plan", "session", "2026-12-03", ["tagesplan"]);
    await storeAt("Personal reminder", "note", "2026-12-04", ["personal"]);
    await storeAt("Entity alpha", "entity", "2026-12-05", []);
    await storeAt("Pattern alpha", "pattern", "2026-12-06", []);
    await storeAt("Workflow alpha", "workflow", "2026-12-07", []);

    await system.rebuildIndex();
  }, TEST_TIMEOUT);

  afterAll(async () => {
    try {
      await system.stop();
    } finally {
      await cleanupTempDir(tempDir);
    }
  }, TEST_TIMEOUT);

  test("a single type filters results and different filters combine with AND", async () => {
    const result = await system.search({ types: ["decision"], tags: ["tech"] });

    expect(result.results.map((entry) => entry.id)).toEqual([
      "dec-003",
      "dec-001",
    ]);
    expect(
      result.results.every((entry) => entry.knowledgeType === "decision"),
    ).toBe(true);
    expect(result.results.every((entry) => entry.type === "semantic")).toBe(
      true,
    );
  });

  test("several types are ORed", async () => {
    const result = await system.search({
      types: ["decision", "incident"],
      since: "2026-12-02",
    });

    expect(result.results.map((entry) => entry.id)).toEqual([
      "dec-003",
      "inc-001",
    ]);
  });

  test("since and until compare created dates inclusively", async () => {
    const result = await system.search({
      tags: ["catalog"],
      since: "2026-12-01",
      until: "2026-12-03",
    });

    expect(
      new Set(result.results.slice(0, 2).map((entry) => entry.id)),
    ).toEqual(new Set(["session-003", "dec-003"]));
    expect(result.results.slice(2).map((entry) => entry.id)).toEqual([
      "session-002",
      "inc-001",
      "dec-002",
      "session-001",
    ]);
  });

  test("a filter-only search defaults to newest first, id tie-break, and limit 10", async () => {
    const result = await system.search({ tags: ["catalog"] });

    expect(result.totalFound).toBe(11);
    expect(result.results).toHaveLength(10);
    expect(result.results.slice(0, 4).map((entry) => entry.id)).toEqual([
      "wf-001",
      "pat-001",
      "entity-001",
      "note-001",
    ]);
    expect(
      new Set(result.results.slice(4, 6).map((entry) => entry.id)),
    ).toEqual(new Set(["session-003", "dec-003"]));
    expect(result.results.slice(6).map((entry) => entry.id)).toEqual([
      "session-002",
      "inc-001",
      "dec-002",
      "session-001",
    ]);
    for (const entry of result.results) {
      expect(entry.id).toBeDefined();
      expect(entry.title).toBeDefined();
      expect(entry.type).toBeDefined();
      expect(entry.tags).toBeArray();
    }
  });

  test("totalFound is counted before an explicit limit", async () => {
    const result = await system.search({
      types: ["session"],
      tags: ["tagesplan"],
      limit: 1,
    });

    expect(result.totalFound).toBe(3);
    expect(result.results.map((entry) => entry.id)).toEqual(["session-003"]);
  });

  test('sort "date" changes query ordering without changing its matches', async () => {
    const byScore = await system.search({
      query: "filterneedle",
      minScore: 0,
      limit: 20,
    });
    const byDate = await system.search({
      query: "filterneedle",
      minScore: 0,
      limit: 20,
      sort: "date",
    });

    expect(new Set(byDate.results.map((entry) => entry.id))).toEqual(
      new Set(byScore.results.map((entry) => entry.id)),
    );
    expect(byDate.results.slice(0, 4).map((entry) => entry.id)).toEqual([
      "wf-001",
      "pat-001",
      "entity-001",
      "note-001",
    ]);
    expect(
      new Set(byDate.results.slice(4, 6).map((entry) => entry.id)),
    ).toEqual(new Set(["session-003", "dec-003"]));
    expect(byDate.results.slice(6).map((entry) => entry.id)).toEqual([
      "session-002",
      "inc-001",
      "dec-002",
      "session-001",
      "dec-001",
    ]);
  });

  test("an empty search is rejected without dumping the store", async () => {
    await expect(system.search({})).rejects.toThrow(/query/i);
  });

  test.each([
    ["since", "1.12.2026"],
    ["since", "2026-13-01"],
    ["until", "2026-02-30"],
  ] as const)("invalid %s date %s names the field", async (field, value) => {
    await expect(
      system.search({ types: ["decision"], [field]: value }),
    ).rejects.toThrow(new RegExp(field, "i"));
  });

  test("an unknown type is rejected and named", async () => {
    await expect(system.search({ types: ["mystery"] })).rejects.toThrow(
      /mystery/i,
    );
  });
});
