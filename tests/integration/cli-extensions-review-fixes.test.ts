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

// Eine zweite private Erweiterung mit Bindestrich im Id-Präfix ("ops-log-001").
function opsLogStartFile(): string {
  return `import { runCli } from ${JSON.stringify(CLI)};
import type { Extension } from ${JSON.stringify(join(ROOT, "src", "index.ts"))};
const opslog: Extension = {
  name: "opslog",
  version: "1.0.0",
  description: "ops log",
  knowledgeTypes: [{ type: "opsnote", dir: "episodic/opsnotes", v1Type: "episodic", idPrefix: "ops-log" }],
  schema: { table: "opslog_meta", columns: [{ name: "text", type: "TEXT" }] },
  tools: [{
    name: "opslog_add",
    description: "add",
    inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
    async handler(input, ctx) {
      const { text } = input as { text: string };
      const id = await ctx.memory.store({ title: text, type: "opsnote", content: text });
      return { id };
    },
  }],
};
await runCli(process.argv.slice(2), { extensions: [opslog] });
`;
}

// Befunde aus dem Review von #38: das normale CLI lädt eine private Erweiterung nicht, kennt aber
// ihre Typen aus dem Register. Es darf weder den Index zerstören noch den falschen Eintrag löschen.
describe("plain CLI on a store with a private extension (#38 review)", () => {
  let project: string;
  let opsStart: string;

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
  const files = () => [
    ...new Bun.Glob("**/*.md").scanSync({
      cwd: join(project, ".agent-memory"),
    }),
  ];
  const store = (title: string, content: string) =>
    ok(CLI, [
      "store",
      "--type",
      "decision",
      "--title",
      title,
      "--content",
      content,
    ]);

  beforeAll(async () => {
    project = await createTempDir();
    writeFileSync(join(project, "package.json"), '{"name":"ext-review-test"}');
    opsStart = join(project, "ops-memory.ts");
    writeFileSync(opsStart, opsLogStartFile());
    ok(START, ["extensions", "install", "notelog"]);
    store("Rollback", "We rolled back because of log-001.");
    ok(START, ["notelog_add", "--text", "Deploy done"]);
  }, TEST_TIMEOUT);

  afterAll(async () => {
    await cleanupTempDir(project);
  });

  test(
    "plain rebuild-index keeps the extension's entries and its table",
    () => {
      ok(CLI, ["rebuild-index"]);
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
    "plain forget of an extension id deletes that entry, also when none is left",
    () => {
      const first = JSON.parse(
        ok(CLI, ["forget", "--query", "log-001", "--confirm"]).stdout,
      );
      expect(first.forgotten).toHaveLength(1);
      expect(String(first.forgotten[0])).toContain("log-001");

      // Kein log-Eintrag mehr im Index: "log-001" bleibt trotzdem eine Id.
      const again = JSON.parse(
        ok(CLI, ["forget", "--query", "log-001", "--confirm"]).stdout,
      );
      expect(again.forgotten).toEqual([]);
      expect(again.message).toContain('has the id "log-001"');
      expect(files().some((f) => f.includes("dec-001"))).toBe(true);
    },
    TEST_TIMEOUT,
  );

  test(
    "an id prefix with a hyphen is an id for the plain CLI",
    () => {
      ok(opsStart, ["extensions", "install", "opslog"]);
      store("Outage", "The outage is logged as ops-log-001.");
      ok(opsStart, ["opslog_add", "--text", "Restarted the queue"]);
      const result = JSON.parse(
        ok(CLI, ["forget", "--query", "ops-log-001", "--confirm"]).stdout,
      );
      expect(result.forgotten).toHaveLength(1);
      expect(String(result.forgotten[0])).toContain("ops-log-001");
      expect(files().some((f) => f.includes("outage"))).toBe(true);
    },
    TEST_TIMEOUT,
  );

  test(
    "a search through the start file works while another process holds the write lock",
    () => {
      // Der Start darf nichts schreiben, wenn sich nichts geändert hat: ohne busy_timeout
      // scheiterte sonst jede Leseoperation neben einem laufenden import mit "database is locked".
      ok(START, ["search", "--query", "deploy"]);
      const lock = new Database(join(project, INDEX));
      try {
        lock.run("BEGIN IMMEDIATE");
        lock.run("UPDATE extensions SET config = config");
        const result = run(START, ["search", "--query", "deploy"]);
        expect(result.stderr).not.toContain("database is locked");
        expect(result.exitCode).toBe(0);
      } finally {
        lock.run("ROLLBACK");
        lock.close();
      }
    },
    TEST_TIMEOUT,
  );

  test(
    "the first start after the upgrade works while another process holds the write lock",
    () => {
      // Ein Store von main hat die Spalte knowledge_types noch nicht. Die Migration darf eine
      // lesende Operation nicht scheitern lassen, wenn gerade ein anderer Prozess schreibt.
      const db = new Database(join(project, INDEX));
      db.run("ALTER TABLE extensions DROP COLUMN knowledge_types");
      db.close();
      const lock = new Database(join(project, INDEX));
      try {
        lock.run("BEGIN IMMEDIATE");
        lock.run("UPDATE extensions SET config = config");
        const result = run(START, ["search", "--query", "deploy"]);
        expect(result.stderr).not.toContain("database is locked");
        expect(result.exitCode).toBe(0);
      } finally {
        lock.run("ROLLBACK");
        lock.close();
      }
      // Ohne Sperre holt der nächste Start die Migration nach.
      ok(START, ["search", "--query", "deploy"]);
      const columns = rows("PRAGMA table_info(extensions)") as Array<{
        name: string;
      }>;
      expect(columns.some((c) => c.name === "knowledge_types")).toBe(true);

      // Spalte da, aber leer (Zeile von vor der Spalte): das Nachtragen darf ebenfalls warten.
      const db2 = new Database(join(project, INDEX));
      db2.run("UPDATE extensions SET knowledge_types = NULL");
      db2.close();
      const lock2 = new Database(join(project, INDEX));
      try {
        lock2.run("BEGIN IMMEDIATE");
        lock2.run("UPDATE extensions SET config = config");
        const again = run(START, ["search", "--query", "deploy"]);
        expect(again.stderr).not.toContain("database is locked");
        expect(again.exitCode).toBe(0);
      } finally {
        lock2.run("ROLLBACK");
        lock2.close();
      }
    },
    TEST_TIMEOUT,
  );

  test(
    "after uninstall, rebuild-index stops before touching the index",
    () => {
      ok(START, ["notelog_add", "--text", "Second deploy"]);
      ok(START, ["extensions", "uninstall", "notelog"]);
      const before = rows("SELECT id FROM knowledge ORDER BY id");
      const result = run(CLI, ["rebuild-index"]);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("lognote");
      expect(result.stderr).toContain("Install the extension");
      expect(rows("SELECT id FROM knowledge ORDER BY id")).toEqual(before);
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
