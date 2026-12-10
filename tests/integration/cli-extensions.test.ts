import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanupTempDir, createTempDir } from "../helpers/fixtures.ts";

const WORKTREE = join(import.meta.dir, "..", "..");
const CLI = join(WORKTREE, "src", "cli.ts");
const INDEX = join(".agent-memory", ".index", "search.sqlite");
const TEST_TIMEOUT = 120_000;

type CliResult = {
  exitCode: number;
  stdout: string;
  stderr: string;
};

function run(entry: string, args: string[], cwd: string): CliResult {
  const process = Bun.spawnSync(["bun", entry, ...args, "--no-global"], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: process.exitCode,
    stdout: process.stdout.toString(),
    stderr: process.stderr.toString(),
  };
}

function privateStartFile(): string {
  return `import { runCli } from ${JSON.stringify(CLI)};
import type { Extension } from ${JSON.stringify(join(WORKTREE, "src", "index.ts"))};

const myExt: Extension = {
  name: "testext",
  version: "1.0.0",
  description: "Private integration-test extension",
  schema: {
    table: "testext_meta",
    columns: [{ name: "note", type: "TEXT" }],
  },
  tools: [{
    name: "testext_add",
    description: "Store a note owned by the private extension",
    inputSchema: {
      type: "object",
      properties: { note: { type: "string" } },
      required: ["note"],
    },
    async handler(input, ctx) {
      const { note } = input as { note: string };
      const id = await ctx.memory.store({
        title: "Private extension note",
        type: "note",
        content: note,
        tags: ["private-extension"],
      });
      ctx.db.run(
        "INSERT INTO testext_meta (entry_id, note) VALUES (?, ?)",
        [id, note],
      );
      await ctx.memory.setExtensionData(id, "testext", { note });
      return { id, note };
    },
  }],
};

await runCli(process.argv.slice(2), { extensions: [myExt] });
`;
}

describe("runCli with private extensions", () => {
  let project: string;
  let startFile: string;

  beforeAll(async () => {
    project = await createTempDir();
    writeFileSync(
      join(project, "package.json"),
      '{"name":"cli-extension-test"}',
    );
    startFile = join(project, "start.ts");
    writeFileSync(startFile, privateStartFile());
  });

  afterAll(async () => {
    await cleanupTempDir(project);
  });

  test(
    "importing src/cli.ts is inert",
    async () => {
      const importProject = await createTempDir();
      try {
        writeFileSync(
          join(importProject, "package.json"),
          '{"name":"cli-import-test"}',
        );
        const importer = join(importProject, "import-cli.ts");
        writeFileSync(importer, `import ${JSON.stringify(CLI)};\n`);

        const result = run(importer, [], importProject);
        expect(result.exitCode).toBe(0);
        expect(result.stdout).toBe("");
        expect(result.stderr).toBe("");
        expect(existsSync(join(importProject, ".agent-memory"))).toBe(false);
      } finally {
        await cleanupTempDir(importProject);
      }
    },
    TEST_TIMEOUT,
  );

  test("package exports the CLI entry point", () => {
    const pkg = JSON.parse(
      readFileSync(join(WORKTREE, "package.json"), "utf8"),
    );
    expect(pkg.exports?.["./cli"]?.bun).toBe("./src/cli.ts");
  });

  test(
    "private extension lifecycle and core commands work through a start file",
    () => {
      const listed = run(startFile, ["extensions", "list"], project);
      expect(listed.exitCode).toBe(0);
      const available = JSON.parse(listed.stdout) as Array<{
        name: string;
        installed: boolean;
      }>;
      expect(available).toContainEqual(
        expect.objectContaining({ name: "bookmark" }),
      );
      expect(available).toContainEqual(
        expect.objectContaining({ name: "testext", installed: false }),
      );

      const installed = run(
        startFile,
        ["extensions", "install", "testext"],
        project,
      );
      expect(installed.exitCode).toBe(0);

      const status = run(
        startFile,
        ["extensions", "status", "testext"],
        project,
      );
      expect(status.exitCode).toBe(0);
      expect(JSON.parse(status.stdout)).toEqual(
        expect.objectContaining({ name: "testext", installed: true }),
      );

      let db = new Database(join(project, INDEX), { readonly: true });
      expect(
        db
          .query(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
          )
          .get("testext_meta"),
      ).toBeDefined();
      db.close();

      const added = run(
        startFile,
        ["testext_add", "--note", "private-extension-needle"],
        project,
      );
      expect(added.exitCode).toBe(0);
      expect(JSON.parse(added.stdout)).toEqual(
        expect.objectContaining({ note: "private-extension-needle" }),
      );

      const stored = run(
        startFile,
        [
          "store",
          "--title",
          "Core command through private start file",
          "--type",
          "note",
          "--content",
          "core-command-needle",
        ],
        project,
      );
      expect(stored.exitCode).toBe(0);
      const searched = run(
        startFile,
        ["search", "--query", "core-command-needle"],
        project,
      );
      expect(searched.exitCode).toBe(0);
      expect(searched.stdout).toContain("core-command-needle");

      const normalSearch = run(
        CLI,
        ["search", "--query", "private-extension-needle"],
        project,
      );
      expect(normalSearch.exitCode).toBe(0);
      expect(normalSearch.stdout).toContain("private-extension-needle");
      const normalList = run(CLI, ["extensions", "list"], project);
      expect(normalList.exitCode).toBe(0);
      expect(normalList.stdout).not.toContain("testext");

      const markdownBefore = [
        ...new Bun.Glob("**/*.md").scanSync({
          cwd: join(project, ".agent-memory"),
          absolute: true,
        }),
      ];
      expect(
        markdownBefore.some((file) =>
          readFileSync(file, "utf8").includes("testext"),
        ),
      ).toBe(true);

      const uninstalled = run(
        startFile,
        ["extensions", "uninstall", "testext"],
        project,
      );
      expect(uninstalled.exitCode).toBe(0);

      db = new Database(join(project, INDEX), { readonly: true });
      expect(
        db
          .query(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
          )
          .get("testext_meta"),
      ).toBeNull();
      db.close();
      const markdownAfter = [
        ...new Bun.Glob("**/*.md").scanSync({
          cwd: join(project, ".agent-memory"),
          absolute: true,
        }),
      ];
      expect(
        markdownAfter.every(
          (file) => !readFileSync(file, "utf8").includes("testext"),
        ),
      ).toBe(true);

      const unavailable = run(
        startFile,
        ["testext_add", "--note", "after-uninstall"],
        project,
      );
      expect(unavailable.exitCode).toBe(1);
      expect(unavailable.stderr).toContain("Unknown command");
    },
    TEST_TIMEOUT,
  );

  test(
    "a private extension cannot shadow a built-in extension",
    async () => {
      const collisionProject = await createTempDir();
      try {
        writeFileSync(
          join(collisionProject, "package.json"),
          '{"name":"cli-extension-collision-test"}',
        );
        const collisionStart = join(collisionProject, "start.ts");
        writeFileSync(
          collisionStart,
          `import { runCli } from ${JSON.stringify(CLI)};
import type { Extension } from ${JSON.stringify(join(WORKTREE, "src", "index.ts"))};
const collision: Extension = {
  name: "bookmark",
  version: "1.0.0",
  description: "collision",
  schema: { table: "collision_meta", columns: [] },
  tools: [],
};
await runCli(process.argv.slice(2), { extensions: [collision] });
`,
        );

        const result = run(
          collisionStart,
          ["extensions", "list"],
          collisionProject,
        );
        expect(result.exitCode).toBe(1);
        expect(result.stderr).toContain("bookmark");
      } finally {
        await cleanupTempDir(collisionProject);
      }
    },
    TEST_TIMEOUT,
  );
});

describe("shipped private-extension example", () => {
  let project: string;
  const example = join(WORKTREE, "examples", "private-extension", "memory.ts");

  beforeAll(async () => {
    project = await createTempDir();
    writeFileSync(
      join(project, "package.json"),
      '{"name":"private-extension-example-test"}',
    );
  });

  afterAll(async () => {
    await cleanupTempDir(project);
  });

  test(
    "installs, runs both tools, and uninstalls the notelog example",
    () => {
      const projectArgs = ["--project-dir", project];
      const installed = run(
        example,
        ["extensions", "install", "notelog", ...projectArgs],
        project,
      );
      expect(installed.exitCode).toBe(0);

      const added = run(
        example,
        ["notelog_add", "--text", "hello", ...projectArgs],
        project,
      );
      expect(added.exitCode).toBe(0);
      expect(JSON.parse(added.stdout)).toEqual(
        expect.objectContaining({ id: expect.any(String), text: "hello" }),
      );

      const listed = run(example, ["notelog_list", ...projectArgs], project);
      expect(listed.exitCode).toBe(0);
      expect(JSON.parse(listed.stdout)).toContainEqual(
        expect.objectContaining({ id: expect.any(String), text: "hello" }),
      );

      const uninstalled = run(
        example,
        ["extensions", "uninstall", "notelog", ...projectArgs],
        project,
      );
      expect(uninstalled.exitCode).toBe(0);

      const unavailable = run(
        example,
        ["notelog_add", "--text", "after uninstall", ...projectArgs],
        project,
      );
      expect(unavailable.exitCode).toBe(1);
      expect(unavailable.stderr).toContain("Unknown command");
    },
    TEST_TIMEOUT,
  );
});
