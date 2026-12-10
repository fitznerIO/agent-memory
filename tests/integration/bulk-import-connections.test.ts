import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createMemorySystem } from "../../src/index.ts";
import type { MemoryStoreInput, MemorySystem } from "../../src/index.ts";
import { parseMarkdown } from "../../src/memory/parser.ts";
import { cleanupTempDir, createTempDir } from "../helpers/fixtures.ts";

const TEST_TIMEOUT = 120_000;

function markdownFiles(baseDir: string): string[] {
  if (!existsSync(baseDir)) return [];
  return [...new Bun.Glob("**/*.md").scanSync({ cwd: baseDir })].sort();
}

describe("memoryStoreBatch connection validation", () => {
  let tempDir: string;
  let system: MemorySystem;
  let existingTargetId: string;

  beforeAll(async () => {
    tempDir = await createTempDir();
    system = createMemorySystem({
      baseDir: tempDir,
      sqlitePath: join(tempDir, ".index", "search.sqlite"),
    });
    await system.start();
  }, TEST_TIMEOUT);

  afterAll(async () => {
    try {
      await system.stop();
    } finally {
      await cleanupTempDir(tempDir);
    }
  }, TEST_TIMEOUT);

  const ensureExistingTarget = async (): Promise<string> => {
    if (existingTargetId) return existingTargetId;
    const target = await system.memoryStore({
      type: "entity",
      title: "Lighthouse lamp",
      content: "A neutral reference entry for connection validation.",
    });
    existingTargetId = target.id;
    return target.id;
  };

  const frontmatterConnections = async (id: string): Promise<unknown> => {
    const entry = await system.searchIndex.getKnowledgeById(id);
    expect(entry).not.toBeNull();
    if (!entry) throw new Error(`Expected indexed entry ${id}`);
    const document = parseMarkdown(
      readFileSync(join(tempDir, entry.filePath), "utf-8"),
    );
    return document.frontmatter.connections;
  };

  const connectionRows = async (): Promise<unknown[]> => {
    const entries = await system.searchIndex.getAllKnowledgeEntries();
    const rows = await Promise.all(
      entries.map((entry) =>
        system.searchIndex.getConnections(entry.id, "outgoing"),
      ),
    );
    return rows
      .flat()
      .map(({ source_id, target_id, type, note }) => ({
        source_id,
        target_id,
        type,
        note,
      }))
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  };

  const snapshot = async (targetId?: string) => ({
    knowledgeIds: (await system.searchIndex.getAllKnowledgeEntries())
      .map((entry) => entry.id)
      .sort(),
    markdown: markdownFiles(tempDir),
    connections: await connectionRows(),
    targetConnections: targetId
      ? await frontmatterConnections(targetId)
      : undefined,
  });

  const expectRejectedBatch = async (
    inputs: MemoryStoreInput[],
    targetId?: string,
    extraMessage?: RegExp,
  ): Promise<void> => {
    const before = await snapshot(targetId);
    let thrown: unknown;
    try {
      await system.memoryStoreBatch(inputs);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(Error);
    const message = (thrown as Error).message;
    expect(message).toMatch(/entry 1/i);
    expect(message).toMatch(/connection/i);
    if (extraMessage) expect(message).toMatch(extraMessage);
    expect(await snapshot(targetId)).toEqual(before);
  };

  const threeEntries = (
    suffix: string,
    connection: unknown,
  ): MemoryStoreInput[] => [
    {
      type: "note",
      title: `Granite quarry prefix ${suffix}`,
      content: `Valid prefix content for ${suffix}.`,
    },
    {
      type: "decision",
      title: `Granite quarry connection ${suffix}`,
      content: `Connection validation content for ${suffix}.`,
      connections: [connection],
    } as unknown as MemoryStoreInput,
    {
      type: "workflow",
      title: `Granite quarry suffix ${suffix}`,
      content: `Valid suffix content for ${suffix}.`,
    },
  ];

  test(
    "refuses a connection to an id that another entry in the batch would receive",
    async () => {
      await expectRejectedBatch([
        {
          type: "decision",
          title: "Choose granite survey",
          content: "The first decision would receive dec-001.",
        },
        {
          type: "decision",
          title: "Schedule granite survey",
          content: "The second decision must not connect within the batch.",
          connections: [{ target: "dec-001", type: "related" }],
        },
      ]);
    },
    TEST_TIMEOUT,
  );

  test(
    "rejects a connection without a type before writing any entry",
    async () => {
      const targetId = await ensureExistingTarget();
      await expectRejectedBatch(
        threeEntries("missing type", { target: targetId }),
        targetId,
      );
    },
    TEST_TIMEOUT,
  );

  test(
    "rejects an unknown connection type before writing any entry",
    async () => {
      const targetId = await ensureExistingTarget();
      await expectRejectedBatch(
        threeEntries("unknown type", {
          target: targetId,
          type: "inspired_by",
        }),
        targetId,
      );
    },
    TEST_TIMEOUT,
  );

  test(
    "rejects a missing connection target before writing any entry",
    async () => {
      await ensureExistingTarget();
      await expectRejectedBatch(
        threeEntries("missing target entry", {
          target: "dec-999",
          type: "related",
        }),
        existingTargetId,
        /dec-999/,
      );
    },
    TEST_TIMEOUT,
  );

  const malformedConnections: Array<[string, unknown]> = [
    ["null", null],
    ["a string", "related to the quarry"],
    ["no target", { type: "related" }],
    ["a non-string target", { target: 42, type: "related" }],
    [
      "a non-string note",
      { target: "existing-target-placeholder", type: "related", note: 5 },
    ],
  ];

  for (const [label, malformed] of malformedConnections) {
    test(
      `rejects a malformed connection with ${label} before writing any entry`,
      async () => {
        const targetId = await ensureExistingTarget();
        const connection =
          label === "a non-string note"
            ? { target: targetId, type: "related", note: 5 }
            : malformed;
        await expectRejectedBatch(
          threeEntries(`malformed ${label}`, connection),
          targetId,
        );
      },
      TEST_TIMEOUT,
    );
  }

  test(
    "a corrected rerun stores every entry and both directions of the connection",
    async () => {
      const targetId = await ensureExistingTarget();
      const bad = threeEntries("corrected rerun", {
        target: "dec-999",
        type: "builds_on",
      });
      await expectRejectedBatch(bad, targetId, /dec-999/);

      const corrected = threeEntries("corrected rerun", {
        target: targetId,
        type: "builds_on",
        note: "Extends the lamp record",
      });
      const result = await system.memoryStoreBatch(corrected);

      expect(result).toMatchObject({ stored: 3, skipped: 0 });
      const connected = result.results[1];
      expect(connected).toBeDefined();
      if (!connected) throw new Error("Expected the connected batch result");
      const sourceConnections = await frontmatterConnections(connected.id);
      expect(sourceConnections).toContainEqual({
        target: targetId,
        type: "builds_on",
        note: "Extends the lamp record",
      });
      expect(await frontmatterConnections(targetId)).toContainEqual({
        target: connected.id,
        type: "extended_by",
        note: "Extends the lamp record",
      });

      const indexed = await system.searchIndex.getConnections(
        connected.id,
        "outgoing",
      );
      expect(indexed).toContainEqual(
        expect.objectContaining({
          target_id: targetId,
          type: "builds_on",
          note: "Extends the lamp record",
        }),
      );
    },
    TEST_TIMEOUT,
  );

  test(
    "stores a valid connection to an entry that existed before the batch",
    async () => {
      const targetId = await ensureExistingTarget();
      const result = await system.memoryStoreBatch([
        {
          type: "note",
          title: "Lighthouse maintenance note",
          content: "The lamp is inspected at neutral intervals.",
          connections: [{ target: targetId, type: "related" }],
        },
      ]);

      expect(result).toMatchObject({ stored: 1, skipped: 0 });
      const stored = result.results[0];
      expect(stored).toBeDefined();
      if (!stored) throw new Error("Expected one stored batch result");
      expect(await frontmatterConnections(stored.id)).toContainEqual({
        target: targetId,
        type: "related",
      });
    },
    TEST_TIMEOUT,
  );
});
