import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { type MemorySystem, createMemorySystem } from "../../src/index.ts";
import type { MemorySearchOutput } from "../../src/shared/types.ts";
import { cleanupTempDir, createTempDir } from "../helpers/fixtures.ts";

const CLI = join(import.meta.dir, "..", "..", "src", "cli.ts");
const TEST_TIMEOUT = 120_000;
const query = "prism";

describe("search tracking with limits and CLI values", () => {
  let root: string;
  let project: string;
  let globalDir: string;
  let system: MemorySystem;

  beforeAll(async () => {
    root = await createTempDir();
    project = join(root, "project");
    const baseDir = join(project, ".agent-memory");
    globalDir = join(root, "global");
    const globalSqlitePath = join(globalDir, ".index", "search.sqlite");
    const writer = createMemorySystem({
      baseDir: globalDir,
      sqlitePath: globalSqlitePath,
    });
    await writer.start();
    try {
      // Two IDs overlap with the project. The third survives deduplication.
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
      await system.memoryStore({
        title,
        type: "decision",
        content: `The ${title} uses a quartz prism.`,
      });
    }
  }, TEST_TIMEOUT);

  afterAll(async () => {
    try {
      await system?.stop();
    } finally {
      await cleanupTempDir(root);
    }
  }, TEST_TIMEOUT);

  async function counters() {
    const counts = new Map<string, number>();
    for (const [source, index] of [
      ["project", system.searchIndex],
      ["global", system.globalSearchIndex],
    ] as const) {
      if (!index) throw new Error("Missing global index");
      for (const { id } of await index.getAllKnowledgeEntries()) {
        const entry = await index.getKnowledgeById(id);
        if (!entry) throw new Error(`Missing ${source} entry ${id}`);
        counts.set(`${source}/${id}`, entry.accessCount);
      }
    }
    expect(counts.size).toBe(5);
    return counts;
  }

  async function checkLimitedSearch(
    search: () => MemorySearchOutput | Promise<MemorySearchOutput>,
  ) {
    const expected = await counters();
    const { results } = await search();
    expect(results).toHaveLength(1);
    const [hit] = results;
    if (!hit) throw new Error("Missing search hit");
    const key = `${hit.storeSource}/${hit.id}`;
    const count = expected.get(key);
    if (count === undefined) throw new Error(`Unexpected hit ${key}`);
    expected.set(key, count + 1);
    expect(await counters()).toEqual(expected);
  }

  function cli(...args: string[]): MemorySearchOutput {
    const result = Bun.spawnSync([
      "bun",
      CLI,
      "search",
      "--query",
      query,
      ...args,
      "--project-dir",
      project,
      "--global-dir",
      globalDir,
    ]);
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    return JSON.parse(result.stdout.toString());
  }

  test(
    "tracked query with limit 1 counts only the returned hit",
    () =>
      checkLimitedSearch(() => system.search({ query, limit: 1, track: true })),
    TEST_TIMEOUT,
  );

  test(
    "tracked filter-only search with limit 1 counts only the returned hit",
    () =>
      checkLimitedSearch(() =>
        system.search({ types: ["decision"], limit: 1, track: true }),
      ),
    TEST_TIMEOUT,
  );

  for (const value of ["false", "0"]) {
    test(
      `CLI --track ${value} leaves both stores unchanged`,
      async () => {
        const before = await counters();
        const { results } = cli("--track", value);
        expect(results.some((hit) => hit.storeSource === "project")).toBe(true);
        expect(results.some((hit) => hit.storeSource === "global")).toBe(true);
        expect(await counters()).toEqual(before);
      },
      TEST_TIMEOUT,
    );
  }

  test(
    "CLI --limit 1 with bare --track counts only the returned hit",
    () => checkLimitedSearch(() => cli("--limit", "1", "--track")),
    TEST_TIMEOUT,
  );

  // README und CHANGELOG versprechen auch die ausgeschriebene Form "--track true".
  test(
    "CLI --limit 1 with --track true counts only the returned hit",
    () => checkLimitedSearch(() => cli("--limit", "1", "--track", "true")),
    TEST_TIMEOUT,
  );
});
