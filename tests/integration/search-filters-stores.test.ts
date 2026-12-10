import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createMemorySystem } from "../../src/index.ts";
import type { MemorySystem } from "../../src/index.ts";
import { parseMarkdown, serializeMarkdown } from "../../src/shared/markdown.ts";
import { cleanupTempDir, createTempDir } from "../helpers/fixtures.ts";

const TEST_TIMEOUT = 120_000;
const TODAY = new Date().toISOString().slice(0, 10);
const THIS_YEAR = TODAY.slice(0, 4);
const BETWEEN_DATE = `${Number(THIS_YEAR) - 1}-06-01`;

async function setCreated(
  baseDir: string,
  filePath: string,
  created: string,
): Promise<void> {
  const path = join(baseDir, filePath);
  const document = parseMarkdown(await readFile(path, "utf8"));
  document.frontmatter.created = created;
  document.frontmatter.updated = created;
  await writeFile(path, serializeMarkdown(document));
}

describe("search filters keep project and global entries apart", () => {
  let projectDir: string;
  let globalDir: string;
  let system: MemorySystem;

  beforeAll(async () => {
    projectDir = await createTempDir();
    globalDir = await createTempDir();

    const projectWriter = createMemorySystem({
      baseDir: projectDir,
      sqlitePath: join(projectDir, ".index", "search.sqlite"),
    });
    await projectWriter.start();
    const lighthouse = await projectWriter.memoryStore({
      title: "Lighthouse lamp",
      type: "decision",
      content:
        "The Lighthouse lamp uses a harbor prism and the projectdateword marker.",
      tags: ["alpha"],
    });
    const cedar = await projectWriter.memoryStore({
      title: "Cedar bridge",
      type: "decision",
      content:
        "The Cedar bridge is the connected project entry with projectdateword.",
      tags: ["project-link"],
    });
    await setCreated(projectDir, lighthouse.file_path, "2020-01-01");
    await setCreated(projectDir, cedar.file_path, "2024-06-01");
    await projectWriter.rebuildIndex();
    await projectWriter.memoryConnect({
      source_id: lighthouse.id,
      target_id: cedar.id,
      type: "related",
    });
    await projectWriter.stop();

    const globalWriter = createMemorySystem({
      baseDir: globalDir,
      sqlitePath: join(globalDir, ".index", "search.sqlite"),
    });
    await globalWriter.start();
    const granite = await globalWriter.memoryStore({
      title: "Granite quarry",
      type: "decision",
      content: "The Granite quarry has a globalonlyword marker.",
      tags: ["beta"],
    });
    const silver = await globalWriter.memoryStore({
      title: "Silver orchard",
      type: "decision",
      content: "The Silver orchard is not connected to another entry.",
      tags: ["global-unconnected"],
    });
    await setCreated(globalDir, granite.file_path, TODAY);
    await setCreated(globalDir, silver.file_path, BETWEEN_DATE);
    await globalWriter.rebuildIndex();
    await globalWriter.stop();

    system = createMemorySystem({
      baseDir: projectDir,
      sqlitePath: join(projectDir, ".index", "search.sqlite"),
      globalDir,
      globalSqlitePath: join(globalDir, ".index", "search.sqlite"),
    });
    await system.start();
  }, TEST_TIMEOUT);

  afterAll(async () => {
    try {
      await system?.stop();
    } finally {
      await cleanupTempDir(projectDir);
      await cleanupTempDir(globalDir);
    }
  }, TEST_TIMEOUT);

  test("a project tag returns only the project entry with the shared id", async () => {
    const result = await system.search({ tags: ["alpha"] });

    expect(result.results).toHaveLength(1);
    expect(result.results[0]).toMatchObject({
      storeSource: "project",
      id: "dec-001",
      title: "Lighthouse lamp",
    });
  });

  test("a global tag returns only the global entry with the shared id", async () => {
    const result = await system.search({ tags: ["beta"] });

    expect(result.results).toHaveLength(1);
    expect(result.results[0]).toMatchObject({
      storeSource: "global",
      id: "dec-001",
      title: "Granite quarry",
    });
    expect(result.results[0]?.tags).toContain("beta");
  });

  test("since uses the created date from the entry's own store", async () => {
    const result = await system.search({ since: `${THIS_YEAR}-01-01` });

    expect(result.results).toEqual([
      expect.objectContaining({
        storeSource: "global",
        id: "dec-001",
        title: "Granite quarry",
        created: TODAY,
      }),
    ]);
  });

  test("until uses the created date from the entry's own store", async () => {
    const result = await system.search({ until: "2020-12-31" });

    expect(result.results).toEqual([
      expect.objectContaining({
        storeSource: "project",
        id: "dec-001",
        title: "Lighthouse lamp",
        created: "2020-01-01",
      }),
    ]);
  });

  test(
    "a project tag cannot admit a global query hit with the same id",
    async () => {
      const result = await system.search({
        query: "globalonlyword",
        tags: ["alpha"],
        minScore: 2,
      });

      expect(result.results).toEqual([]);
    },
    TEST_TIMEOUT,
  );

  test(
    "an unfiltered global query hit is enriched from the global store",
    async () => {
      const result = await system.search({
        query: "globalonlyword",
        minScore: 2,
      });

      expect(result.results).toHaveLength(1);
      expect(result.results[0]).toMatchObject({
        storeSource: "global",
        id: "dec-001",
        title: "Granite quarry",
        tags: ["beta"],
        knowledgeType: "decision",
        created: TODAY,
      });
    },
    TEST_TIMEOUT,
  );

  test("connected_to returns only the connected project entry", async () => {
    const result = await system.search({ connected_to: "dec-001" });

    expect(result.results).toEqual([
      expect.objectContaining({
        storeSource: "project",
        id: "dec-002",
        title: "Cedar bridge",
      }),
    ]);
  });

  test(
    'sort "date" uses each project hit\'s date despite a colliding global id',
    async () => {
      const result = await system.search({
        query: "projectdateword",
        minScore: 2,
        limit: 10,
        sort: "date",
      });

      expect(
        result.results.map(({ storeSource, id, created }) => ({
          storeSource,
          id,
          created,
        })),
      ).toEqual([
        { storeSource: "project", id: "dec-002", created: "2024-06-01" },
        { storeSource: "project", id: "dec-001", created: "2020-01-01" },
      ]);
    },
    TEST_TIMEOUT,
  );
});
