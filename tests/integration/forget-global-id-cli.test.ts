import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createMemorySystem } from "../../src/index.ts";
import type { MemoryStoreOutput } from "../../src/shared/types.ts";
import { cleanupTempDir, createTempDir } from "../helpers/fixtures.ts";

const CLI = join(import.meta.dir, "..", "..", "src", "cli.ts");
const TEST_TIMEOUT = 120_000;

describe("forget: shared project and global id through the CLI", () => {
  let tempDir: string;
  let project: string;
  let projectMemory: string;
  let globalMemory: string;
  let projectDecision: MemoryStoreOutput;

  beforeAll(async () => {
    tempDir = await createTempDir();
    project = join(tempDir, "project");
    projectMemory = join(project, ".agent-memory");
    globalMemory = join(tempDir, "global", ".agent-memory");
    mkdirSync(project, { recursive: true });
    writeFileSync(join(project, "package.json"), '{"name":"test-project"}');

    const globalSeedSystem = createMemorySystem({
      baseDir: globalMemory,
      sqlitePath: join(globalMemory, ".index", "search.sqlite"),
    });
    await globalSeedSystem.start();
    const globalDecision = await globalSeedSystem.memoryStore({
      title: "Granite quarry",
      type: "decision",
      content: "The granite quarry closes every winter.",
    });
    const globalPattern = await globalSeedSystem.memoryStore({
      title: "Tide table pattern",
      type: "pattern",
      content: "The tide table repeats on a regular cycle.",
    });
    expect(globalDecision.id).toBe("dec-001");
    expect(globalPattern.id).toBe("pat-001");
    await globalSeedSystem.stop();

    const projectSeedSystem = createMemorySystem({
      baseDir: projectMemory,
      sqlitePath: join(projectMemory, ".index", "search.sqlite"),
    });
    await projectSeedSystem.start();
    projectDecision = await projectSeedSystem.memoryStore({
      title: "Lighthouse lamp",
      type: "decision",
      content: "The lighthouse lamp turns every ten seconds.",
    });
    const projectOnlyDecision = await projectSeedSystem.memoryStore({
      title: "Stone wall repair",
      type: "decision",
      content: "The old stone wall gets new mortar in spring.",
    });
    expect(projectDecision.id).toBe("dec-001");
    expect(projectOnlyDecision.id).toBe("dec-002");
    await projectSeedSystem.stop();
  }, TEST_TIMEOUT);

  afterAll(async () => {
    await cleanupTempDir(tempDir);
  });

  test(
    "refuses to forget an id present in both stores",
    () => {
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
          globalMemory,
        ],
        {
          cwd: project,
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const stdout = process.stdout.toString();
      const result = JSON.parse(stdout);

      expect(process.exitCode).toBe(0);
      expect(result.success).toBe(false);
      expect(result.message).toContain("global");
      expect(existsSync(join(projectMemory, projectDecision.file_path))).toBe(
        true,
      );
    },
    TEST_TIMEOUT,
  );
});
