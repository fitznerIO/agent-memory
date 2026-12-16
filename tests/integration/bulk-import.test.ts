import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createMemorySystem } from "../../src/index.ts";
import type { MemoryStoreInput, MemorySystem } from "../../src/index.ts";
import { parseMarkdown } from "../../src/memory/parser.ts";
import { cleanupTempDir, createTempDir } from "../helpers/fixtures.ts";

const TEST_TIMEOUT = 120_000;

interface MemoryStoreBatchOutput {
  stored: number;
  skipped: number;
  results: Array<{
    index: number;
    status: "stored" | "skipped";
    id: string;
    file_path: string;
  }>;
}

type BatchMemorySystem = MemorySystem & {
  memoryStoreBatch(
    inputs: MemoryStoreInput[],
  ): Promise<MemoryStoreBatchOutput>;
};

function markdownFiles(baseDir: string): string[] {
  if (!existsSync(baseDir)) return [];
  return [...new Bun.Glob("**/*.md").scanSync({ cwd: baseDir })].sort();
}

function idNumber(id: string): number {
  return Number.parseInt(id.slice(id.lastIndexOf("-") + 1), 10);
}

describe("memoryStoreBatch", () => {
  let tempDir: string;
  let system: BatchMemorySystem;

  beforeAll(async () => {
    tempDir = await createTempDir();
    system = createMemorySystem({
      baseDir: tempDir,
      sqlitePath: join(tempDir, ".index", "search.sqlite"),
    }) as BatchMemorySystem;
    await system.start();
  }, TEST_TIMEOUT);

  afterAll(async () => {
    try {
      await system.stop();
    } finally {
      await cleanupTempDir(tempDir);
    }
  }, TEST_TIMEOUT);

  test(
    "returns an empty result for an empty input array",
    async () => {
      expect(await system.memoryStoreBatch([])).toEqual({
        stored: 0,
        skipped: 0,
        results: [],
      });
    },
    TEST_TIMEOUT,
  );

  test(
    "accepts every built-in knowledge type and preserves input order",
    async () => {
      const types = [
        "decision",
        "incident",
        "entity",
        "pattern",
        "workflow",
        "note",
        "session",
      ] as const;
      const result = await system.memoryStoreBatch(
        types.map((type, index) => ({
          type,
          title: `Built-in type ${type}`,
          content: `Unique built-in content ${index} for ${type}.`,
        })),
      );

      expect(result.stored).toBe(types.length);
      expect(result.skipped).toBe(0);
      expect(result.results.map((row) => row.index)).toEqual([
        0, 1, 2, 3, 4, 5, 6,
      ]);
      expect(result.results.every((row) => row.status === "stored")).toBe(
        true,
      );
    },
    TEST_TIMEOUT,
  );

  test(
    "validates every entry before writing and does not consume an id",
    async () => {
      const filesBefore = markdownFiles(tempDir);

      await expect(
        system.memoryStoreBatch([
          {
            type: "workflow",
            title: "Must never be written",
            content: "This valid entry precedes an invalid entry.",
          },
          {
            type: "not-registered",
            title: "Invalid type",
            content: "This makes the whole batch invalid.",
          },
        ]),
      ).rejects.toThrow(/entry 1/i);

      expect(markdownFiles(tempDir)).toEqual(filesBefore);

      const next = await system.memoryStore({
        type: "workflow",
        title: "First workflow after rejected batch",
        content: "The rejected batch must not reserve an identifier.",
      });
      // The built-in-types test stored wf-001; the rejected entry must not consume wf-002.
      expect(next.id).toBe("wf-002");
    },
    TEST_TIMEOUT,
  );

  test(
    "rejects malformed title, content, type, and tags with the first invalid index",
    async () => {
      const invalidInputs: unknown[] = [
        { type: "note", title: "", content: "content" },
        { type: "note", title: "title", content: "" },
        { type: "unknown", title: "title", content: "content" },
        { type: "note", title: "title", content: "content", tags: "tag" },
        {
          type: "note",
          title: "title",
          content: "content",
          tags: ["valid", 42],
        },
      ];

      for (const invalid of invalidInputs) {
        await expect(
          system.memoryStoreBatch([
            {
              type: "note",
              title: "Valid prefix",
              content: "Still must not be written.",
            },
            invalid as MemoryStoreInput,
          ]),
        ).rejects.toThrow(/entry 1/i);
      }
    },
    TEST_TIMEOUT,
  );

  test(
    "writes the same markdown shape, search index, tag index, and connections as memoryStore",
    async () => {
      const target = await system.memoryStore({
        type: "entity",
        title: "Bulk connection target",
        content: "A target used by the batch frontmatter test.",
      });
      const result = await system.memoryStoreBatch([
        {
          type: "decision",
          title: "Choose Cinnabar Transport",
          content: "Cinnabar transport is the selected bulk import mechanism.",
          tags: ["Architecture", "BULK"],
          connections: [
            {
              target: target.id,
              type: "builds_on",
              note: "Uses the target",
            },
          ],
        },
      ]);

      expect(result).toMatchObject({ stored: 1, skipped: 0 });
      const row = result.results[0]!;
      expect(row).toMatchObject({ index: 0, status: "stored" });
      expect(existsSync(join(tempDir, row.file_path))).toBe(true);

      const doc = parseMarkdown(
        readFileSync(join(tempDir, row.file_path), "utf-8"),
      );
      expect(doc.frontmatter).toMatchObject({
        id: row.id,
        title: "Choose Cinnabar Transport",
        type: "decision",
        tags: ["architecture", "bulk"],
        connections: [
          {
            target: target.id,
            type: "builds_on",
            note: "Uses the target",
          },
        ],
      });
      expect(doc.frontmatter.created).toBeDefined();
      expect(doc.frontmatter.updated).toBeDefined();
      expect(doc.body).toBe(
        "Cinnabar transport is the selected bulk import mechanism.",
      );

      const search = await system.search({ query: "Cinnabar" });
      expect(search.results.some((hit) => hit.id === row.id)).toBe(true);

      const later = await system.memoryStore({
        type: "note",
        title: "Inspect tags after batch",
        content: "The bulk tags should already be indexed.",
      });
      expect(later.existing_tags).toContain("architecture");
      expect(later.existing_tags).toContain("bulk");
    },
    TEST_TIMEOUT,
  );

  test(
    "continues sequential ids independently per type in input order",
    async () => {
      const existingNote = await system.memoryStore({
        type: "note",
        title: "Sequential baseline note",
        content: "Baseline for mixed batch identifiers.",
      });
      const existingDecision = await system.memoryStore({
        type: "decision",
        title: "Sequential baseline decision",
        content: "Decision baseline for mixed batch identifiers.",
      });

      const result = await system.memoryStoreBatch([
        { type: "note", title: "Mixed note one", content: "Mixed A" },
        {
          type: "decision",
          title: "Mixed decision",
          content: "Mixed B",
        },
        { type: "note", title: "Mixed note two", content: "Mixed C" },
      ]);

      expect(result.results.map((row) => row.id)).toEqual([
        `note-${String(idNumber(existingNote.id) + 1).padStart(3, "0")}`,
        `dec-${String(idNumber(existingDecision.id) + 1).padStart(3, "0")}`,
        `note-${String(idNumber(existingNote.id) + 2).padStart(3, "0")}`,
      ]);
    },
    TEST_TIMEOUT,
  );

  test(
    "skips existing and in-batch duplicates but stores same title with different content",
    async () => {
      const inputs: MemoryStoreInput[] = [
        {
          type: "pattern",
          title: "Idempotent Quartz Pattern",
          content: "  Trimmed duplicate content.  ",
        },
        {
          type: "pattern",
          title: "Idempotent Quartz Pattern",
          content: "Trimmed duplicate content.",
        },
        {
          type: "pattern",
          title: "Idempotent Quartz Pattern",
          content: "Different content must be stored.",
        },
      ];

      const first = await system.memoryStoreBatch(inputs);
      expect(first.stored).toBe(2);
      expect(first.skipped).toBe(1);
      expect(first.results.map((row) => row.status)).toEqual([
        "stored",
        "skipped",
        "stored",
      ]);
      expect(first.results[1]!.id).toBe(first.results[0]!.id);
      expect(first.results[1]!.file_path).toBe(first.results[0]!.file_path);

      const filesAfterFirst = markdownFiles(tempDir);
      const second = await system.memoryStoreBatch(inputs);
      expect(second.stored).toBe(0);
      expect(second.skipped).toBe(inputs.length);
      expect(second.results.every((row) => row.status === "skipped")).toBe(
        true,
      );
      expect(second.results.map((row) => row.id)).toEqual(
        first.results.map((row) => row.id),
      );
      expect(markdownFiles(tempDir)).toEqual(filesAfterFirst);
    },
    TEST_TIMEOUT,
  );
});
