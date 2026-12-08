import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createMemorySystem } from "../../src/index.ts";
import type { MemorySystem } from "../../src/index.ts";
import type { MemoryStoreOutput } from "../../src/shared/types.ts";
import { cleanupTempDir, createTempDir } from "../helpers/fixtures.ts";

const TEST_TIMEOUT = 120_000;

describe("forget(): an id shared by the project and global stores", () => {
  let tempDir: string;
  let projectMemory: string;
  let globalMemory: string;
  let system: MemorySystem;
  let projectDecision: MemoryStoreOutput;
  let projectOnlyDecision: MemoryStoreOutput;
  let globalDecision: MemoryStoreOutput;
  let globalPattern: MemoryStoreOutput;
  let projectDecisionSource: string;

  const projectPath = (entry: MemoryStoreOutput) =>
    join(projectMemory, entry.file_path);
  const globalPath = (entry: MemoryStoreOutput) =>
    join(globalMemory, entry.file_path);

  async function restoreProjectDecision(): Promise<void> {
    if (existsSync(projectPath(projectDecision))) return;
    writeFileSync(projectPath(projectDecision), projectDecisionSource);
    await system.rebuildIndex();
  }

  async function expectSharedIdRefusal(query: string): Promise<void> {
    const result = await system.forget({
      query,
      scope: "entry",
      confirm: true,
    });

    try {
      expect(result.success).toBe(false);
      expect(result.forgotten).toEqual([]);
      expect(result.message).toContain("dec-001");
      expect(result.message).toContain("global");
      expect(result.message).toContain("Lighthouse lamp");
      expect(result.message).toContain("Granite quarry");
      expect(result.message).toContain("Nothing was forgotten");
      expect(existsSync(projectPath(projectDecision))).toBe(true);
      expect(existsSync(globalPath(globalDecision))).toBe(true);
      expect(
        await system.searchIndex.getKnowledgeById("dec-001"),
      ).toBeDefined();
    } finally {
      await restoreProjectDecision();
    }
  }

  beforeAll(async () => {
    tempDir = await createTempDir();
    projectMemory = join(tempDir, "project", ".agent-memory");
    globalMemory = join(tempDir, "global", ".agent-memory");

    const globalSeedSystem = createMemorySystem({
      baseDir: globalMemory,
      sqlitePath: join(globalMemory, ".index", "search.sqlite"),
    });
    await globalSeedSystem.start();
    globalDecision = await globalSeedSystem.memoryStore({
      title: "Granite quarry",
      type: "decision",
      content: "The granite quarry closes every winter.",
    });
    globalPattern = await globalSeedSystem.memoryStore({
      title: "Tide table pattern",
      type: "pattern",
      content: "The tide table repeats on a regular cycle.",
    });
    expect(globalDecision.id).toBe("dec-001");
    expect(globalPattern.id).toBe("pat-001");
    await globalSeedSystem.stop();

    system = createMemorySystem({
      baseDir: projectMemory,
      sqlitePath: join(projectMemory, ".index", "search.sqlite"),
      globalDir: globalMemory,
      globalSqlitePath: join(globalMemory, ".index", "search.sqlite"),
    });
    await system.start();
    projectDecision = await system.memoryStore({
      title: "Lighthouse lamp",
      type: "decision",
      content: "The lighthouse lamp turns every ten seconds.",
    });
    projectOnlyDecision = await system.memoryStore({
      title: "Stone wall repair",
      type: "decision",
      content: "The old stone wall gets new mortar in spring.",
    });
    expect(projectDecision.id).toBe("dec-001");
    expect(projectOnlyDecision.id).toBe("dec-002");
    projectDecisionSource = readFileSync(projectPath(projectDecision), "utf8");
  }, TEST_TIMEOUT);

  afterAll(async () => {
    try {
      await system.stop();
    } catch {
      // The setup may have failed before the system was ready.
    }
    await cleanupTempDir(tempDir);
  }, TEST_TIMEOUT);

  test(
    "refuses an id that exists in both stores",
    async () => {
      await expectSharedIdRefusal("dec-001");
    },
    TEST_TIMEOUT,
  );

  for (const query of ["DEC-001", "[[dec-001]]"]) {
    test(
      `refuses the shared id query ${query}`,
      async () => {
        await expectSharedIdRefusal(query);
      },
      TEST_TIMEOUT,
    );
  }

  test(
    "deletes an id that exists only in the project store",
    async () => {
      const result = await system.forget({
        query: "dec-002",
        scope: "entry",
        confirm: true,
      });

      expect(result.success).toBe(true);
      expect(result.forgotten).toEqual([projectOnlyDecision.file_path]);
      expect(existsSync(projectPath(projectOnlyDecision))).toBe(false);
    },
    TEST_TIMEOUT,
  );

  test(
    "does not delete an id that exists only in the global store",
    async () => {
      const result = await system.forget({
        query: "pat-001",
        scope: "entry",
        confirm: true,
      });

      expect(result.forgotten).toEqual([]);
      expect(result.message).toContain(
        "No entry in the project store has the id",
      );
      expect(existsSync(globalPath(globalPattern))).toBe(true);
    },
    TEST_TIMEOUT,
  );

  test(
    "a phrase deletes the project entry but leaves the global entry",
    async () => {
      const result = await system.forget({
        query: "Lighthouse lamp",
        scope: "entry",
        confirm: true,
      });

      expect(result.success).toBe(true);
      expect(result.forgotten).toEqual([projectDecision.file_path]);
      expect(existsSync(projectPath(projectDecision))).toBe(false);
      expect(existsSync(globalPath(globalDecision))).toBe(true);
    },
    TEST_TIMEOUT,
  );

  test(
    "without a global store an id is deleted as before",
    async () => {
      const standaloneMemory = join(tempDir, "standalone", ".agent-memory");
      const standalone = createMemorySystem({
        baseDir: standaloneMemory,
        sqlitePath: join(standaloneMemory, ".index", "search.sqlite"),
      });

      try {
        await standalone.start();
        const entry = await standalone.memoryStore({
          title: "Lighthouse lamp",
          type: "decision",
          content: "The lighthouse lamp turns every ten seconds.",
        });
        expect(entry.id).toBe("dec-001");

        const result = await standalone.forget({
          query: "dec-001",
          scope: "entry",
          confirm: true,
        });

        expect(result.success).toBe(true);
        expect(result.forgotten).toEqual([entry.file_path]);
        expect(existsSync(join(standaloneMemory, entry.file_path))).toBe(false);
      } finally {
        await standalone.stop();
      }
    },
    TEST_TIMEOUT,
  );
});
