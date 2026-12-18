import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createMemorySystem } from "../../src/index.ts";
import type { MemorySystem } from "../../src/index.ts";
import { parseMarkdown, serializeMarkdown } from "../../src/shared/markdown.ts";
import { cleanupTempDir, createTempDir } from "../helpers/fixtures.ts";

const TEST_TIMEOUT = 120_000;
const CLI = join(import.meta.dir, "..", "..", "src", "cli.ts");
const TODAY = new Date().toISOString().slice(0, 10);

async function setCreated(baseDir: string, filePath: string, created: string) {
  const path = join(baseDir, filePath);
  const document = parseMarkdown(await readFile(path, "utf8"));
  document.frontmatter.created = created;
  document.frontmatter.updated = created;
  await writeFile(path, serializeMarkdown(document));
}

// Befunde aus dem Review von #36: Zugriffszählung im richtigen Store, Datumssortierung vor dem Limit.
describe("search review fixes (#36)", () => {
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
    const old = await projectWriter.memoryStore({
      title: "Old webhook",
      type: "decision",
      content: "The webhook retries three times.",
      tags: ["alpha"],
    });
    const fresh = await projectWriter.memoryStore({
      title: "New webhook",
      type: "decision",
      content: "The webhook retries three times, now with backoff.",
      tags: ["alpha"],
    });
    await setCreated(projectDir, old.file_path, "2020-01-01");
    await setCreated(projectDir, fresh.file_path, TODAY);
    await projectWriter.rebuildIndex();
    await projectWriter.stop();

    const globalWriter = createMemorySystem({
      baseDir: globalDir,
      sqlitePath: join(globalDir, ".index", "search.sqlite"),
    });
    await globalWriter.start();
    await globalWriter.memoryStore({
      title: "Granite quarry",
      type: "decision",
      content: "The Granite quarry has a globalonlyword marker.",
      tags: ["beta"],
    });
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

  const counts = async () => ({
    project: (await system.searchIndex.getKnowledgeById("dec-001"))
      ?.accessCount,
    global: (await system.globalSearchIndex?.getKnowledgeById("dec-001"))
      ?.accessCount,
  });

  test("a tracked filter-only hit in the global store counts the access there", async () => {
    const before = await counts();
    const result = await system.search({ tags: ["beta"] });
    expect(result.results.map((r) => r.storeSource)).toEqual(["global"]);
    expect(await counts()).toEqual(before);

    await system.search({ tags: ["beta"], track: true });
    const after = await counts();
    expect(after.global).toBe((before.global ?? 0) + 1);
    expect(after.project).toBe(before.project);
  });

  test("a tracked query hit in the global store counts the access there", async () => {
    const before = await counts();
    const result = await system.search({
      query: "globalonlyword Granite quarry",
    });
    expect(result.results[0]?.storeSource).toBe("global");
    expect(await counts()).toEqual(before);

    await system.search({ query: "globalonlyword Granite quarry", track: true });
    const after = await counts();
    expect(after.global).toBeGreaterThan(before.global ?? 0);
    expect(after.project).toBe(before.project);
  }, TEST_TIMEOUT);

  test("--sort date picks the newest hit before the limit cuts", async () => {
    const result = await system.search({
      query: "webhook retries three times",
      sort: "date",
      limit: 1,
    });
    // Nach Score gewinnt die alte Entscheidung; das prüft, dass der Test die Lücke wirklich trifft.
    const byScore = await system.search({
      query: "webhook retries three times",
      limit: 1,
    });
    expect(byScore.results.map((r) => r.title)).toEqual(["Old webhook"]);
    expect(result.results.map((r) => r.title)).toEqual(["New webhook"]);
  }, TEST_TIMEOUT);

  test("reading a global file counts the access in the global store", async () => {
    const hit = (await system.search({ tags: ["beta"] })).results[0];
    const before = await counts();
    await system.read({ path: hit?.source as string });
    const after = await counts();
    expect(after.global).toBe((before.global ?? 0) + 1);
    expect(after.project).toBe(before.project);
  });

  test(
    '--tags "" is refused',
    async () => {
      const cliProject = await createTempDir();
      try {
        writeFileSync(join(cliProject, "package.json"), '{"name":"x"}');
        const proc = Bun.spawnSync(
          ["bun", CLI, "search", "--query", "x", "--tags", "", "--no-global"],
          { cwd: cliProject, stdout: "pipe", stderr: "pipe" },
        );
        expect(proc.exitCode).toBe(1);
        expect(proc.stderr.toString()).toContain("Missing value for --tags");
      } finally {
        await cleanupTempDir(cliProject);
      }
    },
    TEST_TIMEOUT,
  );

  test(
    "--tags without a value is refused",
    async () => {
      const cliProject = await createTempDir();
      try {
        writeFileSync(join(cliProject, "package.json"), '{"name":"x"}');
        const proc = Bun.spawnSync(
          ["bun", CLI, "search", "--tags", "--no-global"],
          { cwd: cliProject, stdout: "pipe", stderr: "pipe" },
        );
        expect(proc.exitCode).toBe(1);
        expect(proc.stderr.toString()).toContain("Missing value for --tags");
      } finally {
        await cleanupTempDir(cliProject);
      }
    },
    TEST_TIMEOUT,
  );
});
