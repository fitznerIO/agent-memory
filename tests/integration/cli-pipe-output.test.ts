import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createMemorySystem } from "../../src/index.ts";
import { cleanupTempDir, createTempDir } from "../helpers/fixtures.ts";

const CLI = join(import.meta.dir, "..", "..", "src", "cli.ts");
const TEST_TIMEOUT = 120_000;
const SEARCH_TERM = "pipeoverflowmarker";

describe("CLI output through a pipe (#29)", () => {
  let project: string;

  beforeAll(async () => {
    project = await createTempDir();
    writeFileSync(join(project, "package.json"), '{"name":"pipe-output-test"}');

    const baseDir = join(project, ".agent-memory");
    const system = createMemorySystem({
      baseDir,
      sqlitePath: join(baseDir, ".index", "search.sqlite"),
    });
    await system.start();

    try {
      const payload = `${SEARCH_TERM} ${"large pipe payload ".repeat(1_800)}`;
      for (let index = 0; index < 50; index++) {
        await system.memoryStore({
          type: "note",
          title: `Large pipe result ${index}`,
          content: `${payload} entry-${index}`,
        });
      }
    } finally {
      await system.stop();
    }
  }, TEST_TIMEOUT);

  afterAll(async () => {
    await cleanupTempDir(project);
  });

  test(
    "search writes complete JSON larger than 64 KiB to stdout",
    () => {
      // Let the CLI fill its inner pipe before cat starts draining it.
      const process = Bun.spawnSync(
        [
          "sh",
          "-c",
          'bun "$1" search --query "$2" --limit 100 --no-global | (sleep 2; cat)',
          "sh",
          CLI,
          SEARCH_TERM,
        ],
        {
          cwd: project,
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const stdout = process.stdout.toString();

      expect(process.exitCode).toBe(0);
      expect(process.stdout.byteLength).toBeGreaterThan(65_536);
      expect(() => JSON.parse(stdout)).not.toThrow();
    },
    TEST_TIMEOUT,
  );
});
