import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { createMemorySystem } from "../../src/index.ts";
import { cleanupTempDir, createTempDir } from "../helpers/fixtures.ts";

const CLI = join(import.meta.dir, "..", "..", "src", "cli.ts");
const TEST_TIMEOUT = 120_000;

describe("CLI search filters keep project and global entries apart", () => {
  let project: string;
  let projectDir: string;
  let globalDir: string;

  beforeAll(async () => {
    project = await createTempDir();
    projectDir = join(project, ".agent-memory");
    globalDir = await createTempDir();

    const projectWriter = createMemorySystem({
      baseDir: projectDir,
      sqlitePath: join(projectDir, ".index", "search.sqlite"),
    });
    await projectWriter.start();
    await projectWriter.memoryStore({
      title: "Lighthouse lamp",
      type: "decision",
      content: "The Lighthouse lamp uses a harbor prism.",
      tags: ["alpha"],
    });
    await projectWriter.stop();

    const globalWriter = createMemorySystem({
      baseDir: globalDir,
      sqlitePath: join(globalDir, ".index", "search.sqlite"),
    });
    await globalWriter.start();
    await globalWriter.memoryStore({
      title: "Granite quarry",
      type: "decision",
      content: "The Granite quarry uses stepped benches.",
      tags: ["beta"],
    });
    await globalWriter.stop();
  }, TEST_TIMEOUT);

  afterAll(async () => {
    await cleanupTempDir(project);
    await cleanupTempDir(globalDir);
  }, TEST_TIMEOUT);

  test(
    "--tags alpha returns only the project entry with the shared id",
    () => {
      const process = Bun.spawnSync([
        "bun",
        CLI,
        "search",
        "--tags",
        "alpha",
        "--project-dir",
        project,
        "--global-dir",
        globalDir,
      ]);

      expect(process.exitCode).toBe(0);
      const output = JSON.parse(process.stdout.toString());
      expect(output.results).toEqual([
        expect.objectContaining({
          storeSource: "project",
          id: "dec-001",
          title: "Lighthouse lamp",
        }),
      ]);
    },
    TEST_TIMEOUT,
  );
});
