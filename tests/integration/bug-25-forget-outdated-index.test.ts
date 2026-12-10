import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanupTempDir, createTempDir } from "../helpers/fixtures.ts";

const CLI = join(import.meta.dir, "..", "..", "src", "cli.ts");
const TEST_TIMEOUT = 120_000;

describe("forget reports an outdated index (#25)", () => {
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
    "a stale candidate is kept and the message recommends rebuild-index",
    () => {
      const stored = run([
        "store",
        "--title",
        "Keeper log",
        "--type",
        "decision",
        "--content",
        "The lighthouse keeper logs every ship.",
      ]);
      expect(stored.exitCode).toBe(0);
      const entry = JSON.parse(stored.stdout);
      const path = join(project, ".agent-memory", entry.file_path);
      writeFileSync(
        path,
        readFileSync(path, "utf8").replace("lighthouse", "harbour"),
      );

      const forgotten = run([
        "forget",
        "--query",
        "lighthouse",
        "--scope",
        "entry",
        "--confirm",
      ]);
      expect(forgotten.exitCode).toBe(0);
      const output = JSON.parse(forgotten.stdout);
      expect(output.forgotten).toEqual([]);
      expect(existsSync(path)).toBe(true);
      expect(output.message).toContain("1 entr");
      expect(output.message).toContain("rebuild-index");
    },
    TEST_TIMEOUT,
  );
});
