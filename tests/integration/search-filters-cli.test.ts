import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createMemorySystem } from "../../src/index.ts";
import type { MemorySystem } from "../../src/index.ts";
import { parseMarkdown, serializeMarkdown } from "../../src/shared/markdown.ts";
import { cleanupTempDir, createTempDir } from "../helpers/fixtures.ts";

const CLI = join(import.meta.dir, "..", "..", "src", "cli.ts");
const TEST_TIMEOUT = 120_000;

describe("agent-memory search filter flags", () => {
  let project: string;

  const run = (args: string[]) => {
    const process = Bun.spawnSync(
      ["bun", CLI, "search", ...args, "--no-global"],
      {
        cwd: project,
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    return {
      exitCode: process.exitCode,
      stdout: process.stdout.toString(),
      stderr: process.stderr.toString(),
    };
  };

  beforeAll(async () => {
    project = await createTempDir();
    writeFileSync(
      join(project, "package.json"),
      '{"name":"search-filter-test"}',
    );

    const baseDir = join(project, ".agent-memory");
    const system: MemorySystem = createMemorySystem({
      baseDir,
      sqlitePath: join(baseDir, ".index", "search.sqlite"),
    });
    await system.start();

    const storeAt = async (
      title: string,
      type: "decision" | "incident" | "session",
      created: string,
      tags: string[],
    ) => {
      const stored = await system.memoryStore({
        title,
        type,
        content: `${title} CLI fixture`,
        tags,
      });
      const path = join(baseDir, stored.file_path);
      const document = parseMarkdown(await readFile(path, "utf8"));
      document.frontmatter.created = created;
      document.frontmatter.updated = created;
      await writeFile(path, serializeMarkdown(document));
    };

    await storeAt("Older daily plan", "session", "2026-12-01", ["tagesplan"]);
    await storeAt("Newest daily plan", "session", "2026-12-05", ["tagesplan"]);
    await storeAt("Old decision", "decision", "2026-11-30", ["release"]);
    await storeAt("Boundary decision", "decision", "2026-12-01", ["release"]);
    await storeAt("New decision", "decision", "2026-12-04", ["release"]);
    await storeAt("Recent incident", "incident", "2026-12-03", ["operations"]);
    await system.rebuildIndex();
    await system.stop();
  }, TEST_TIMEOUT);

  afterAll(async () => {
    await cleanupTempDir(project);
  }, TEST_TIMEOUT);

  test(
    "--type, --tags, and --limit find the newest matching session without a query",
    () => {
      const result = run([
        "--type",
        "session",
        "--tags",
        "tagesplan",
        "--limit",
        "1",
      ]);

      expect(result.exitCode).toBe(0);
      const output = JSON.parse(result.stdout);
      expect(output.totalFound).toBe(2);
      expect(output.results[0]).toMatchObject({
        id: "session-002",
        title: "Newest daily plan",
        type: "episodic",
        knowledgeType: "session",
        tags: ["tagesplan"],
      });
    },
    TEST_TIMEOUT,
  );

  test(
    "--since includes its boundary and lists decisions newest first",
    () => {
      const result = run(["--type", "decision", "--since", "2026-12-01"]);

      expect(result.exitCode).toBe(0);
      const output = JSON.parse(result.stdout);
      expect(output.results.map((entry: { id: string }) => entry.id)).toEqual([
        "dec-003",
        "dec-002",
      ]);
    },
    TEST_TIMEOUT,
  );

  test(
    "--type accepts a comma-separated OR list",
    () => {
      const result = run([
        "--type",
        "decision,session",
        "--since",
        "2026-12-04",
      ]);

      expect(result.exitCode).toBe(0);
      const output = JSON.parse(result.stdout);
      expect(output.results.map((entry: { id: string }) => entry.id)).toEqual([
        "session-002",
        "dec-003",
      ]);
    },
    TEST_TIMEOUT,
  );

  test(
    "search without a query or filter exits 1 and names --query",
    () => {
      const result = run([]);

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toMatch(/--query/i);
    },
    TEST_TIMEOUT,
  );

  test.each([
    ["--since", "1.12.2026"],
    ["--until", "2026-13-01"],
    ["--sort", "newest"],
    ["--type", "mystery"],
  ] as const)(
    "invalid %s value exits 1 and names the flag",
    (flag, value) => {
      const args =
        flag === "--type" ? [flag, value] : ["--type", "session", flag, value];
      const result = run(args);

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain(flag);
    },
    TEST_TIMEOUT,
  );
});
