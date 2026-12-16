import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanupTempDir, createTempDir } from "../helpers/fixtures.ts";

const CLI = join(import.meta.dir, "..", "..", "src", "cli.ts");
const TEST_TIMEOUT = 120_000;

describe("import re-run and closed pipes (review of #34)", () => {
  let project: string;

  const markdownFiles = (): string[] => {
    const store = join(project, ".agent-memory");
    if (!existsSync(store)) return [];
    return [...new Bun.Glob("**/*.md").scanSync({ cwd: store })].sort();
  };

  // Exit-Code des CLI selbst, nicht der des letzten Befehls in der Pipe.
  const runIntoClosedPipe = (args: string[]) => {
    const proc = Bun.spawnSync(
      [
        "bash",
        "-c",
        'bun "$@" | true; exit "${PIPESTATUS[0]}"',
        "bash",
        CLI,
        ...args,
      ],
      { cwd: project, stdout: "pipe", stderr: "pipe" },
    );
    return { exitCode: proc.exitCode, stderr: proc.stderr.toString() };
  };

  beforeAll(async () => {
    project = await createTempDir();
    writeFileSync(
      join(project, "package.json"),
      '{"name":"import-fixes-test"}',
    );
  });

  afterAll(async () => {
    await cleanupTempDir(project);
  });

  test(
    "re-importing an entry with --- in title, tag and note skips it",
    () => {
      const file = join(project, "dashes.json");
      writeFileSync(
        file,
        JSON.stringify([
          {
            type: "decision",
            title: "Before --- after",
            tags: ["x---y"],
            content: "Body one",
          },
        ]),
      );
      const run = () =>
        Bun.spawnSync(["bun", CLI, "import", file, "--quiet", "--no-global"], {
          cwd: project,
          stdout: "pipe",
          stderr: "pipe",
        });

      const first = run();
      expect(first.exitCode).toBe(0);
      expect(first.stdout.toString()).toContain("imported 1 stored, 0 skipped");

      const second = run();
      expect(second.exitCode).toBe(0);
      expect(second.stdout.toString()).toContain(
        "imported 0 stored, 1 skipped",
      );
      expect(
        markdownFiles().filter((f) => f.includes("before-after")),
      ).toHaveLength(1);
    },
    TEST_TIMEOUT,
  );

  test(
    "a store whose reader closed the pipe still exits 0",
    () => {
      const result = runIntoClosedPipe([
        "store",
        "--type",
        "decision",
        "--title",
        "Pipe closed",
        "--content",
        "stored although nobody reads stdout",
        "--no-global",
      ]);
      expect(result.stderr).not.toContain("EPIPE");
      expect(result.exitCode).toBe(0);
      expect(markdownFiles().some((f) => f.includes("pipe-closed"))).toBe(true);
    },
    TEST_TIMEOUT,
  );
});
