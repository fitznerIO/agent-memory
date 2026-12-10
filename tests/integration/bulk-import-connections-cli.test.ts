import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseMarkdown } from "../../src/memory/parser.ts";
import { cleanupTempDir, createTempDir } from "../helpers/fixtures.ts";

const CLI = join(import.meta.dir, "..", "..", "src", "cli.ts");
const TEST_TIMEOUT = 120_000;

describe("agent-memory import connection validation", () => {
  let project: string;
  let importFile: string;
  let targetId: string;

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

  const markdownFiles = (): string[] => {
    const store = join(project, ".agent-memory");
    if (!existsSync(store)) return [];
    return [...new Bun.Glob("**/*.md").scanSync({ cwd: store })].sort();
  };

  const entries = (target: string) => [
    {
      type: "note",
      title: "Granite import prefix",
      content: "A valid entry before the connected entry.",
    },
    {
      type: "decision",
      title: "Granite import connection",
      content: "A decision connected to an existing neutral target.",
      connections: [{ target, type: "builds_on" }],
    },
    {
      type: "workflow",
      title: "Granite import suffix",
      content: "A valid entry after the connected entry.",
    },
  ];

  beforeAll(async () => {
    project = await createTempDir();
    writeFileSync(
      join(project, "package.json"),
      '{"name":"connection-import-test"}',
    );
    importFile = join(project, "connections.json");

    const target = run([
      "store",
      "--type",
      "entity",
      "--title",
      "Lighthouse lamp",
      "--content",
      "A neutral target that exists before either import.",
    ]);
    expect(target.exitCode).toBe(0);
    targetId = JSON.parse(target.stdout).id;
  }, TEST_TIMEOUT);

  afterAll(async () => {
    await cleanupTempDir(project);
  });

  test(
    "reports the file and entry for a missing connection target without writing",
    () => {
      writeFileSync(importFile, JSON.stringify(entries("dec-999")));
      const before = markdownFiles();
      const result = run(["import", importFile]);

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain(importFile);
      expect(result.stderr).toMatch(/entry 1/i);
      expect(result.stderr).toMatch(/connection/i);
      expect(result.stderr).toContain("dec-999");
      expect(markdownFiles()).toEqual(before);
    },
    TEST_TIMEOUT,
  );

  test(
    "imports all entries after the connection target is corrected",
    () => {
      writeFileSync(importFile, JSON.stringify(entries(targetId)));
      const result = run(["import", importFile, "--quiet"]);

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe("imported 3 stored, 0 skipped\n");

      const store = join(project, ".agent-memory");
      const connectedDocument = markdownFiles()
        .map((file) => parseMarkdown(readFileSync(join(store, file), "utf-8")))
        .find(
          (document) =>
            document.frontmatter.title === "Granite import connection",
        );
      expect(connectedDocument).toBeDefined();
      if (!connectedDocument) {
        throw new Error("Expected the imported connected entry");
      }
      expect(connectedDocument.frontmatter.connections).toContainEqual({
        target: targetId,
        type: "builds_on",
      });
    },
    TEST_TIMEOUT,
  );
});
