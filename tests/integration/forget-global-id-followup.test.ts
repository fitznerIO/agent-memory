import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createMemorySystem } from "../../src/index.ts";
import type { MemorySystem } from "../../src/index.ts";
import type { MemoryStoreOutput } from "../../src/shared/types.ts";
import { cleanupTempDir, createTempDir } from "../helpers/fixtures.ts";

const CLI = join(import.meta.dir, "..", "..", "src", "cli.ts");
const TEST_TIMEOUT = 120_000;

interface SharedIdFixture {
  tempDir: string;
  projectMemory: string;
  globalMemory: string;
  system: MemorySystem;
  projectDecision: MemoryStoreOutput;
  globalDecision: MemoryStoreOutput;
}

async function createSharedIdFixture(
  projectTitle: string,
  globalTitle: string,
): Promise<SharedIdFixture> {
  const tempDir = await createTempDir();
  const projectMemory = join(tempDir, "project", ".agent-memory");
  const globalMemory = join(tempDir, "global", ".agent-memory");

  const globalSeedSystem = createMemorySystem({
    baseDir: globalMemory,
    sqlitePath: join(globalMemory, ".index", "search.sqlite"),
  });
  await globalSeedSystem.start();
  const globalDecision = await globalSeedSystem.memoryStore({
    title: globalTitle,
    type: "decision",
    content: "The quarry gate closes before the evening bell.",
  });
  expect(globalDecision.id).toBe("dec-001");
  await globalSeedSystem.stop();

  const system = createMemorySystem({
    baseDir: projectMemory,
    sqlitePath: join(projectMemory, ".index", "search.sqlite"),
    globalDir: globalMemory,
    globalSqlitePath: join(globalMemory, ".index", "search.sqlite"),
  });
  await system.start();
  const projectDecision = await system.memoryStore({
    title: projectTitle,
    type: "decision",
    content: "The harbor lamp is checked before each night watch.",
  });
  expect(projectDecision.id).toBe("dec-001");

  return {
    tempDir,
    projectMemory,
    globalMemory,
    system,
    projectDecision,
    globalDecision,
  };
}

async function cleanupFixture(fixture: SharedIdFixture): Promise<void> {
  await fixture.system.stop();
  await cleanupTempDir(fixture.tempDir);
}

describe("forget(): follow-up handling for ids shared by stores", () => {
  test(
    "suggests --no-global when the project title is itself an id",
    async () => {
      const fixture = await createSharedIdFixture("dec-002", "Granite quarry");

      try {
        const projectOtherDecision = await fixture.system.memoryStore({
          title: "Harbor schedule",
          type: "decision",
          content: "The harbor schedule is posted beside the clock.",
        });
        expect(projectOtherDecision.id).toBe("dec-002");

        const result = await fixture.system.forget({
          query: "dec-001",
          scope: "entry",
          confirm: true,
        });

        expect(result.success).toBe(false);
        expect(result.forgotten).toEqual([]);
        expect(result.message).toContain("Nothing was forgotten");
        expect(result.message).toContain("--no-global");
        expect(result.message).not.toContain('--query "dec-002"');
        expect(
          existsSync(
            join(fixture.projectMemory, fixture.projectDecision.file_path),
          ),
        ).toBe(true);
        expect(
          existsSync(
            join(fixture.projectMemory, projectOtherDecision.file_path),
          ),
        ).toBe(true);
        expect(
          existsSync(
            join(fixture.globalMemory, fixture.globalDecision.file_path),
          ),
        ).toBe(true);
      } finally {
        await cleanupFixture(fixture);
      }
    },
    TEST_TIMEOUT,
  );

  test(
    "names both titles and suggests --no-global for a plain project title",
    async () => {
      const fixture = await createSharedIdFixture(
        "Lighthouse lamp",
        "Granite quarry",
      );

      try {
        const result = await fixture.system.forget({
          query: "dec-001",
          scope: "entry",
          confirm: true,
        });

        expect(result.success).toBe(false);
        expect(result.forgotten).toEqual([]);
        expect(result.message).toContain("Lighthouse lamp");
        expect(result.message).toContain("Granite quarry");
        expect(result.message).toContain("--no-global");
        expect(result.message).not.toContain('--query "Lighthouse lamp"');
      } finally {
        await cleanupFixture(fixture);
      }
    },
    TEST_TIMEOUT,
  );

  test(
    "CLI --no-global deletes the project id and leaves the global id",
    async () => {
      const tempDir = await createTempDir();
      const project = join(tempDir, "project");
      const projectMemory = join(project, ".agent-memory");
      const globalMemory = join(tempDir, "global", ".agent-memory");
      mkdirSync(project, { recursive: true });
      writeFileSync(join(project, "package.json"), '{"name":"test-project"}');

      try {
        const globalSeedSystem = createMemorySystem({
          baseDir: globalMemory,
          sqlitePath: join(globalMemory, ".index", "search.sqlite"),
        });
        await globalSeedSystem.start();
        const globalDecision = await globalSeedSystem.memoryStore({
          title: "Granite quarry",
          type: "decision",
          content: "The quarry gate closes before the evening bell.",
        });
        expect(globalDecision.id).toBe("dec-001");
        await globalSeedSystem.stop();

        const projectSeedSystem = createMemorySystem({
          baseDir: projectMemory,
          sqlitePath: join(projectMemory, ".index", "search.sqlite"),
        });
        await projectSeedSystem.start();
        const projectDecision = await projectSeedSystem.memoryStore({
          title: "Lighthouse lamp",
          type: "decision",
          content: "The harbor lamp is checked before each night watch.",
        });
        expect(projectDecision.id).toBe("dec-001");
        await projectSeedSystem.stop();

        const process = Bun.spawnSync(
          [
            "bun",
            CLI,
            "forget",
            "--query",
            "dec-001",
            "--confirm",
            "--no-global",
            "--project-dir",
            project,
          ],
          { cwd: project, stdout: "pipe", stderr: "pipe" },
        );
        const result = JSON.parse(process.stdout.toString());

        expect(process.exitCode).toBe(0);
        expect(result.success).toBe(true);
        expect(result.forgotten).toEqual([projectDecision.file_path]);
        expect(existsSync(join(projectMemory, projectDecision.file_path))).toBe(
          false,
        );
        expect(existsSync(join(globalMemory, globalDecision.file_path))).toBe(
          true,
        );
      } finally {
        await cleanupTempDir(tempDir);
      }
    },
    TEST_TIMEOUT,
  );

  test(
    "CLI deletes an id when project and global resolve to the same store",
    async () => {
      const tempDir = await createTempDir();
      const project = join(tempDir, "project");
      const memory = join(project, ".agent-memory");
      mkdirSync(project, { recursive: true });
      writeFileSync(join(project, "package.json"), '{"name":"test-project"}');

      try {
        const seedSystem = createMemorySystem({
          baseDir: memory,
          sqlitePath: join(memory, ".index", "search.sqlite"),
        });
        await seedSystem.start();
        const decision = await seedSystem.memoryStore({
          title: "Lighthouse lamp",
          type: "decision",
          content: "The harbor lamp is checked before each night watch.",
        });
        expect(decision.id).toBe("dec-001");
        await seedSystem.stop();

        const process = Bun.spawnSync(
          [
            "bun",
            CLI,
            "forget",
            "--query",
            "dec-001",
            "--confirm",
            "--project-dir",
            project,
            "--global-dir",
            memory,
          ],
          { cwd: project, stdout: "pipe", stderr: "pipe" },
        );
        const result = JSON.parse(process.stdout.toString());

        expect(process.exitCode).toBe(0);
        expect(result.success).toBe(true);
        expect(result.forgotten).toEqual([decision.file_path]);
        expect(existsSync(join(memory, decision.file_path))).toBe(false);
      } finally {
        await cleanupTempDir(tempDir);
      }
    },
    TEST_TIMEOUT,
  );

  test(
    "does not print undefined for a global entry without a title",
    async () => {
      const fixture = await createSharedIdFixture(
        "Lighthouse lamp",
        "Granite quarry",
      );

      try {
        const globalPath = join(
          fixture.globalMemory,
          fixture.globalDecision.file_path,
        );
        const source = readFileSync(globalPath, "utf8");
        const withoutTitle = source.replace(/^title:.*\n/m, "");
        expect(withoutTitle).not.toBe(source);
        writeFileSync(globalPath, withoutTitle);

        const result = await fixture.system.forget({
          query: "dec-001",
          scope: "entry",
          confirm: true,
        });

        expect(result.success).toBe(false);
        expect(result.forgotten).toEqual([]);
        expect(result.message).toContain("Nothing was forgotten");
        expect(result.message).not.toContain("undefined");
        expect(existsSync(globalPath)).toBe(true);
      } finally {
        await cleanupFixture(fixture);
      }
    },
    TEST_TIMEOUT,
  );
});
