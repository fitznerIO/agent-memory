import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanupTempDir, createTempDir } from "../helpers/fixtures.ts";

const CLI = join(import.meta.dir, "..", "..", "src", "cli.ts");
const TEST_TIMEOUT = 120_000;

describe("agent-memory import", () => {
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

  const writeJson = (name: string, value: unknown): string => {
    const path = join(project, name);
    writeFileSync(path, JSON.stringify(value));
    return path;
  };

  const markdownFiles = (): string[] => {
    const store = join(project, ".agent-memory");
    if (!existsSync(store)) return [];
    return [...new Bun.Glob("**/*.md").scanSync({ cwd: store })].sort();
  };

  beforeAll(async () => {
    project = await createTempDir();
    writeFileSync(join(project, "package.json"), '{"name":"bulk-import-test"}');
  });

  afterAll(async () => {
    await cleanupTempDir(project);
  });

  test(
    "requires at least one file argument",
    () => {
      const result = run(["import"]);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toMatch(/import/i);
    },
    TEST_TIMEOUT,
  );

  test(
    "reports a missing file by its path without writing entries",
    () => {
      const missing = "missing-import.json";
      const before = markdownFiles();
      const result = run(["import", missing]);

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain(missing);
      expect(markdownFiles()).toEqual(before);
    },
    TEST_TIMEOUT,
  );

  test(
    "rejects invalid JSON and a non-array top level and names each file",
    () => {
      const invalidJson = join(project, "invalid.json");
      writeFileSync(invalidJson, "{ definitely not json");
      const objectJson = writeJson("object.json", { entries: [] });
      const before = markdownFiles();

      for (const file of [invalidJson, objectJson]) {
        const result = run(["import", file]);
        expect(result.exitCode).toBe(1);
        expect(result.stderr).toContain(file);
        expect(markdownFiles()).toEqual(before);
      }
    },
    TEST_TIMEOUT,
  );

  test(
    "validates every file before writing and reports the file and entry index",
    () => {
      const valid = writeJson("valid-before-invalid.json", [
        {
          type: "note",
          title: "Must remain unwritten",
          content: "The later file invalidates the whole import.",
        },
      ]);
      const invalid = writeJson("invalid-entry.json", [
        {
          type: "note",
          title: "Valid entry zero",
          content: "Valid content.",
        },
        {
          type: "note",
          title: "Valid entry one",
          content: "Valid content.",
        },
        { type: "note", title: "Entry two has no content" },
      ]);
      const before = markdownFiles();
      const result = run(["import", valid, invalid]);

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain(invalid);
      expect(result.stderr).toMatch(/entry 2/i);
      expect(markdownFiles()).toEqual(before);
    },
    TEST_TIMEOUT,
  );

  test(
    "imports several files in order and prints pipe-safe JSON with per-file indexes",
    () => {
      const first = writeJson("first.json", [
        {
          type: "note",
          title: "Amber Bulk One",
          tags: ["CLI", "Amber"],
          content: "Amberword is searchable after a bulk CLI import.",
        },
        {
          type: "note",
          title: "Amber Bulk Two",
          content: "Second note from the first file.",
        },
      ]);
      const second = writeJson("second.json", [
        {
          type: "note",
          title: "Amber Bulk Three",
          content: "Entry from the second file.",
        },
      ]);
      const result = run([
        "import",
        first,
        second,
        "--project-dir",
        project,
      ]);

      expect(result.exitCode).toBe(0);
      const output = JSON.parse(result.stdout);
      expect(output).toMatchObject({ stored: 3, skipped: 0 });
      expect(output.results).toEqual([
        {
          file: first,
          index: 0,
          status: "stored",
          id: "note-001",
          file_path: expect.any(String),
        },
        {
          file: first,
          index: 1,
          status: "stored",
          id: "note-002",
          file_path: expect.any(String),
        },
        {
          file: second,
          index: 0,
          status: "stored",
          id: "note-003",
          file_path: expect.any(String),
        },
      ]);
    },
    TEST_TIMEOUT,
  );

  test(
    "rerunning the same files skips every entry and creates no files",
    () => {
      const first = join(project, "first.json");
      const second = join(project, "second.json");
      const before = markdownFiles();
      const result = run(["import", first, second]);

      expect(result.exitCode).toBe(0);
      const output = JSON.parse(result.stdout);
      expect(output.stored).toBe(0);
      expect(output.skipped).toBe(3);
      expect(
        output.results.every(
          (row: { status: string }) => row.status === "skipped",
        ),
      ).toBe(true);
      expect(markdownFiles()).toEqual(before);
    },
    TEST_TIMEOUT,
  );

  test(
    "quiet mode prints exactly one summary line",
    () => {
      const file = writeJson("quiet.json", [
        {
          type: "decision",
          title: "Quiet bulk decision",
          content: "Quiet import output stays on one line.",
        },
      ]);
      const result = run(["import", file, "--quiet"]);

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe("imported 1 stored, 0 skipped\n");
    },
    TEST_TIMEOUT,
  );

  test(
    "a normal search finds an imported entry",
    () => {
      const result = run(["search", "--query", "Amberword"]);
      expect(result.exitCode).toBe(0);
      const output = JSON.parse(result.stdout);
      expect(
        output.results.some(
          (row: { title?: string }) => row.title === "Amber Bulk One",
        ),
      ).toBe(true);
    },
    TEST_TIMEOUT,
  );
});
