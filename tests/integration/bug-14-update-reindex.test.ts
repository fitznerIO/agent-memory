import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanupTempDir, createTempDir } from "../helpers/fixtures.ts";

const CLI = join(import.meta.dir, "..", "..", "src", "cli.ts");
const TEST_TIMEOUT = 120_000;

describe("update re-indexes entries created by store (#14)", () => {
  let project: string;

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

  beforeAll(async () => {
    project = await createTempDir();
    writeFileSync(join(project, "package.json"), '{"name":"x"}');
  });

  afterAll(async () => {
    await cleanupTempDir(project);
  });

  test(
    "replace reports indexed and search returns the new content",
    () => {
      const stored = run([
        "store",
        "--title",
        "Hosting choice",
        "--type",
        "decision",
        "--content",
        "We host the dashboard on the small VPS.",
      ]);
      expect(stored.exitCode).toBe(0);
      const entry = JSON.parse(stored.stdout);

      const newContent =
        "We replaced the hosting plan with the unique zebrafishword option.";
      const updated = run([
        "update",
        "--path",
        entry.file_path,
        "--content",
        newContent,
        "--reason",
        "test replacement",
      ]);
      expect(updated.exitCode).toBe(0);
      expect(JSON.parse(updated.stdout).indexed).toBe(true);

      const searched = run([
        "search",
        "--query",
        "zebrafishword",
        "--min-score",
        "0",
      ]);
      expect(searched.exitCode).toBe(0);
      const result = JSON.parse(searched.stdout).results.find(
        (candidate: { id?: string }) => candidate.id === entry.id,
      );
      expect(result?.content).toBe(newContent);
    },
    TEST_TIMEOUT,
  );
});
