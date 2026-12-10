import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanupTempDir, createTempDir } from "../helpers/fixtures.ts";

const ROOT = join(import.meta.dir, "..", "..");
const CLI = join(ROOT, "src", "cli.ts");
const START = join(ROOT, "examples", "private-extension", "memory.ts");
const INDEX = join(".agent-memory", ".index", "search.sqlite");
const TEST_TIMEOUT = 180_000;

// Befunde aus dem Review von #38: das normale CLI kennt eine private Erweiterung nicht und darf
// weder den Index zerstören noch beim Löschen den falschen Eintrag treffen.
describe("plain CLI on a store with a private extension (#38 review)", () => {
  let project: string;

  const run = (entry: string, args: string[]) => {
    const proc = Bun.spawnSync(["bun", entry, ...args, "--no-global"], {
      cwd: project,
      stdout: "pipe",
      stderr: "pipe",
    });
    return {
      exitCode: proc.exitCode,
      stdout: proc.stdout.toString(),
      stderr: proc.stderr.toString(),
    };
  };
  const ok = (entry: string, args: string[]) => {
    const r = run(entry, args);
    if (r.exitCode !== 0) throw new Error(`${args.join(" ")}: ${r.stderr}`);
    return r;
  };
  const rows = (sql: string) => {
    const db = new Database(join(project, INDEX), { readonly: true });
    try {
      return db.query(sql).all();
    } finally {
      db.close();
    }
  };

  beforeAll(async () => {
    project = await createTempDir();
    writeFileSync(join(project, "package.json"), '{"name":"ext-review-test"}');
    ok(START, ["extensions", "install", "notelog"]);
    ok(CLI, [
      "store",
      "--type",
      "decision",
      "--title",
      "Rollback",
      "--content",
      "We rolled back because of log-001.",
    ]);
    ok(START, ["notelog_add", "--text", "Deploy done"]);
  }, TEST_TIMEOUT);

  afterAll(async () => {
    await cleanupTempDir(project);
  });

  test(
    "plain rebuild-index refuses before touching the index",
    () => {
      const result = run(CLI, ["rebuild-index"]);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("lognote");
      expect(rows("SELECT id FROM knowledge ORDER BY id")).toEqual([
        { id: "dec-001" },
        { id: "log-001" },
      ]);
      expect(rows("SELECT entry_id FROM notelog_meta")).toEqual([
        { entry_id: "log-001" },
      ]);
    },
    TEST_TIMEOUT,
  );

  test(
    "rebuild-index through the start file keeps the extension's entries",
    () => {
      ok(START, ["rebuild-index"]);
      expect(rows("SELECT id FROM knowledge ORDER BY id")).toEqual([
        { id: "dec-001" },
        { id: "log-001" },
      ]);
      expect(rows("SELECT entry_id FROM notelog_meta")).toEqual([
        { entry_id: "log-001" },
      ]);
    },
    TEST_TIMEOUT,
  );

  test(
    "plain forget of an extension id deletes that entry, not one citing it",
    () => {
      const result = ok(CLI, ["forget", "--query", "log-001", "--confirm"]);
      const output = JSON.parse(result.stdout);
      expect(output.success).toBe(true);
      expect(output.forgotten).toHaveLength(1);
      expect(String(output.forgotten[0])).toContain("log-001");
      const files = [
        ...new Bun.Glob("**/*.md").scanSync({
          cwd: join(project, ".agent-memory"),
        }),
      ];
      expect(files.some((f) => f.includes("dec-001"))).toBe(true);
      expect(files.some((f) => f.includes("log-001"))).toBe(false);
    },
    TEST_TIMEOUT,
  );

  test("agent-memory/cli has types for a TypeScript consumer", () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
    expect(pkg.exports["./cli"]).toMatchObject({
      types: "./dist/cli.d.ts",
      bun: "./src/cli.ts",
    });
    expect(existsSync(join(ROOT, "tsconfig.build.json"))).toBe(true);
  });
});
