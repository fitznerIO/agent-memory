import { afterAll, beforeAll, describe, expect, test } from "bun:test";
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
  const command = message.slice(start);
  const process = Bun.spawnSync([
    "sh",
    "-c",
    'eval "set -- $1"; for a in "$@"; do printf "%s\\n" "$a"; done',
    "sh",
    command,
  ]);

  expect(process.exitCode).toBe(0);
  return process.stdout.toString().trimEnd().split("\n");
}

describe("forget(): shell-safe follow-up for an id list or sentence", () => {
  let tempDir: string;
  let system: MemorySystem;

  beforeAll(async () => {
    tempDir = await createTempDir();
    const projectMemory = join(tempDir, "project", ".agent-memory");
    system = createMemorySystem({
      baseDir: projectMemory,
      sqlitePath: join(projectMemory, ".index", "search.sqlite"),
    });
    await system.start();
  }, TEST_TIMEOUT);

  afterAll(async () => {
    await system.stop();
    await cleanupTempDir(tempDir);
  }, TEST_TIMEOUT);

  test("keeps the built-in id suggestion plain and shell-safe", async () => {
    const result = await system.forget({
      query: "compare dec-010 and dec-011",
      scope: "entry",
      confirm: true,
    });

    expect(result.success).toBe(false);
    expect(result.forgotten).toEqual([]);
    expect(result.message).toContain("one id at a time");
    expect(result.message).toContain("--query dec-010");
    expect(parseSuggestedArguments(result.message)).toEqual([
      "--query",
      "dec-010",
    ]);
  });

  test("quotes an extension id with shell characters in the suggestion", async () => {
    registerKnowledgeType({
      type: "shelllisttest",
      dir: "semantic/shelllisttest",
      v1Type: "semantic",
      idPrefix: "x;echo injected",
    });

    try {
      const id = "x;echo injected-001";
      const result = await system.forget({
        query: `see ${id} again`,
        scope: "entry",
        confirm: true,
      });

      expect(result.success).toBe(false);
      expect(result.forgotten).toEqual([]);
      expect(result.message).toContain("one id at a time");
      expect(parseSuggestedArguments(result.message)).toEqual(["--query", id]);
    } finally {
      unregisterKnowledgeType("shelllisttest");
    }
  });
});
