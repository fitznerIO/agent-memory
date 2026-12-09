import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { createMemorySystem } from "../../src/index.ts";
import type { MemorySystem } from "../../src/index.ts";
import {
  registerKnowledgeType,
  unregisterKnowledgeType,
} from "../../src/shared/knowledge-types.ts";
import { cleanupTempDir, createTempDir } from "../helpers/fixtures.ts";

const TEST_TIMEOUT = 120_000;

function parseSuggestedArguments(message: string): string[] {
  const start = message.indexOf("--query ");
  expect(start).toBeGreaterThanOrEqual(0);
  const noGlobal = message.indexOf("--no-global", start);
  expect(noGlobal).toBeGreaterThanOrEqual(0);
  const end = noGlobal + "--no-global".length;
  const args = message.slice(start, end);
  const process = Bun.spawnSync([
    "sh",
    "-c",
    'eval "set -- $1"; for a in "$@"; do printf "%s\\n" "$a"; done',
    "sh",
    args,
  ]);

  expect(process.exitCode).toBe(0);
  return process.stdout.toString().trimEnd().split("\n");
}

interface SharedIdFixture {
  tempDir: string;
  system: MemorySystem;
}

async function createSharedIdFixture(
  type: string,
  expectedId: string,
): Promise<SharedIdFixture> {
  const tempDir = await createTempDir();
  const projectMemory = join(tempDir, "project", ".agent-memory");
  const globalMemory = join(tempDir, "global", ".agent-memory");

  const globalSeedSystem = createMemorySystem({
    baseDir: globalMemory,
    sqlitePath: join(globalMemory, ".index", "search.sqlite"),
  });
  await globalSeedSystem.start();
  const globalEntry = await globalSeedSystem.memoryStore({
    title: "North archive",
    type,
    content: "The archive index is checked at the end of each week.",
  });
  expect(globalEntry.id).toBe(expectedId);
  await globalSeedSystem.stop();

  const system = createMemorySystem({
    baseDir: projectMemory,
    sqlitePath: join(projectMemory, ".index", "search.sqlite"),
    globalDir: globalMemory,
    globalSqlitePath: join(globalMemory, ".index", "search.sqlite"),
  });
  await system.start();
  const projectEntry = await system.memoryStore({
    title: "South archive",
    type,
    content: "The archive ledger is placed beside the reading desk.",
  });
  expect(projectEntry.id).toBe(expectedId);

  return { tempDir, system };
}

async function cleanupFixture(fixture: SharedIdFixture): Promise<void> {
  await fixture.system.stop();
  await cleanupTempDir(fixture.tempDir);
}

describe("forget(): shell-safe follow-up for ids shared by stores", () => {
  test(
    "keeps the built-in id suggestion plain and shell-safe",
    async () => {
      const fixture = await createSharedIdFixture("decision", "dec-001");

      try {
        const result = await fixture.system.forget({
          query: "dec-001",
          scope: "entry",
          confirm: true,
        });

        expect(result.success).toBe(false);
        expect(result.forgotten).toEqual([]);
        expect(parseSuggestedArguments(result.message)).toEqual([
          "--query",
          "dec-001",
          "--no-global",
        ]);
        expect(result.message).toContain("--query dec-001 --no-global");
      } finally {
        await cleanupFixture(fixture);
      }
    },
    TEST_TIMEOUT,
  );

  test(
    "quotes an extension id with shell characters in the suggestion",
    async () => {
      registerKnowledgeType({
        type: "shelltest",
        dir: "semantic/shelltest",
        v1Type: "semantic",
        idPrefix: "x;echo injected",
      });
      let fixture: SharedIdFixture | undefined;

      try {
        const id = "x;echo injected-001";
        fixture = await createSharedIdFixture("shelltest", id);
        const result = await fixture.system.forget({
          query: id,
          scope: "entry",
          confirm: true,
        });

        expect(result.success).toBe(false);
        expect(result.forgotten).toEqual([]);
        expect(parseSuggestedArguments(result.message)).toEqual([
          "--query",
          id,
          "--no-global",
        ]);
      } finally {
        if (fixture) await cleanupFixture(fixture);
        unregisterKnowledgeType("shelltest");
      }
    },
    TEST_TIMEOUT,
  );
});
