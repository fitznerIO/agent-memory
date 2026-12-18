import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { createMemoryApi } from "../../src/extensions/facade.ts";
import { type MemorySystem, createMemorySystem } from "../../src/index.ts";
import { cleanupTempDir, createTempDir } from "../helpers/fixtures.ts";

const TEST_TIMEOUT = 120_000;
const query = "prism";

describe("search access tracking", () => {
  let root: string;
  let system: MemorySystem;
  let projectEntry: { id: string; file_path: string };

  beforeEach(async () => {
    root = await createTempDir();
    const baseDir = join(root, "project");
    const globalDir = join(root, "global");
    const globalSqlitePath = join(globalDir, ".index", "search.sqlite");
    const writer = createMemorySystem({
      baseDir: globalDir,
      sqlitePath: globalSqlitePath,
    });
    await writer.start();
    try {
      // The first two IDs overlap. The third survives query deduplication.
      for (const title of ["Beacon", "Lantern", "Telescope"]) {
        await writer.memoryStore({
          title,
          type: "decision",
          content: `The ${title} uses a glass prism.`,
        });
      }
    } finally {
      await writer.stop();
    }
    system = createMemorySystem({
      baseDir,
      sqlitePath: join(baseDir, ".index", "search.sqlite"),
      globalDir,
      globalSqlitePath,
    });
    await system.start();
    for (const title of ["Lamp", "Projector"]) {
      projectEntry = await system.memoryStore({
        title,
        type: "decision",
        content: `The ${title} uses a quartz prism.`,
      });
    }
  }, TEST_TIMEOUT);

  afterEach(async () => {
    try {
      await system?.stop();
    } finally {
      await cleanupTempDir(root);
    }
  }, TEST_TIMEOUT);

  async function counters() {
    const values: Record<
      string,
      { accessCount: number; lastAccessed?: string }
    > = {};
    for (const [source, index] of [
      ["project", system.searchIndex],
      ["global", system.globalSearchIndex],
    ] as const) {
      if (!index) throw new Error("Missing global index");
      for (const { id } of await index.getAllKnowledgeEntries()) {
        const entry = await index.getKnowledgeById(id);
        if (!entry) throw new Error(`Missing ${source} entry ${id}`);
        values[`${source}/${id}`] = {
          accessCount: entry.accessCount,
          lastAccessed: entry.lastAccessed,
        };
      }
    }
    return values;
  }

  async function checkSearch(
    search: () => Promise<Array<{ storeSource?: string; id?: string }>>,
    tracked: boolean,
  ) {
    const expected = await counters();
    const hits = await search();
    expect(hits.some((hit) => hit.storeSource === "project")).toBe(true);
    expect(hits.some((hit) => hit.storeSource === "global")).toBe(true);
    for (const hit of hits) {
      const key = `${hit.storeSource}/${hit.id}`;
      const entry = expected[key];
      if (!entry) throw new Error(`Unexpected hit ${key}`);
      if (tracked) {
        entry.accessCount += 1;
        entry.lastAccessed = expect.any(String);
      }
    }
    expect(await counters()).toEqual(expected);
  }

  for (const [name, input] of [
    ["query", { query }],
    ["filter-only", { types: ["decision"] as string[] }],
  ] as const) {
    test(
      `${name} search leaves both stores untouched`,
      async () => {
        await checkSearch(
          async () => (await system.search({ ...input })).results,
          false,
        );
      },
      TEST_TIMEOUT,
    );

    test(
      `${name} search with track counts each hit in its own store`,
      async () => {
        const options = { ...input, track: true };
        await checkSearch(
          async () => (await system.search(options)).results,
          true,
        );
      },
      TEST_TIMEOUT,
    );
  }

  test(
    "read counts one project access",
    async () => {
      const expected = await counters();
      const entry = expected[`project/${projectEntry.id}`];
      if (!entry) throw new Error("Missing project entry");
      entry.accessCount += 1;
      entry.lastAccessed = expect.any(String);
      await system.read({ path: projectEntry.file_path });
      expect(await counters()).toEqual(expected);
    },
    TEST_TIMEOUT,
  );

  test(
    "extension search leaves both stores untouched",
    async () => {
      await checkSearch(() => createMemoryApi(system).search(query), false);
    },
    TEST_TIMEOUT,
  );
});
