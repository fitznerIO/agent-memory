import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanupTempDir, createTempDir } from "../helpers/fixtures.ts";

const CLI = join(import.meta.dir, "..", "..", "src", "cli.ts");
const TEST_TIMEOUT = 120_000;
const FTS_FALLBACK = "falling back to vector-only";

describe("upper-case FTS operator words (#32)", () => {
  let project: string;

  const run = (args: string[]) => {
    const process = Bun.spawnSync(["bun", CLI, ...args, "--no-global"], {
      cwd: project,
      stdout: "pipe",
      stderr: "pipe",
    });
    return {
      exitCode: process.exitCode,
      stdout: process.stdout.toString(),
      stderr: process.stderr.toString(),
    };
  };

  beforeAll(async () => {
    project = await createTempDir();
    writeFileSync(join(project, "package.json"), '{"name":"x"}');
    const stored = run([
      "store",
      "--title",
      "Operator words",
      "--type",
      "decision",
      "--content",
      "Bread AND butter, tea OR coffee, but NOT lemonade.",
    ]);
    expect(stored.exitCode).toBe(0);
  }, TEST_TIMEOUT);

  afterAll(async () => {
    await cleanupTempDir(project);
  });

  test(
    "search keeps the regular full-text channel for AND, OR and NOT",
    () => {
      for (const query of [
        "bread AND butter",
        "tea OR coffee",
        "NOT lemonade",
      ]) {
        const result = run(["search", "--query", query, "--min-score", "0"]);
        expect(result.exitCode).toBe(0);
        expect(result.stderr).not.toContain(FTS_FALLBACK);
        const output = JSON.parse(result.stdout);
        expect(
          output.results.some((entry: { content: string }) =>
            entry.content.includes("Bread AND butter"),
          ),
        ).toBe(true);
      }
    },
    TEST_TIMEOUT,
  );

  test(
    "forget still refuses an upper-case operator query",
    () => {
      const result = run([
        "forget",
        "--query",
        "bread AND butter",
        "--scope",
        "entry",
        "--confirm",
      ]);
      expect(result.exitCode).toBe(0);
      const output = JSON.parse(result.stdout);
      expect(output).toEqual({
        success: false,
        forgotten: [],
        message:
          'Upper-case AND, OR and NOT are ambiguous in a delete, so nothing was forgotten for "bread AND butter". Write them in lower case or use the entry id.',
      });
    },
    TEST_TIMEOUT,
  );
});
