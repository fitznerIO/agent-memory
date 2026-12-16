import { describe, expect, test } from "bun:test";
import { parseMarkdown } from "../../src/shared/markdown.ts";

// Der schließende Begrenzer ist nur eine eigene Zeile "---", nicht jedes "---" im Frontmatter.
describe("parseMarkdown closing delimiter", () => {
  test("a value containing --- does not end the frontmatter", () => {
    const doc = parseMarkdown(
      "---\ntitle: Before --- after\ntags:\n  - a---b\n---\n\nBody one",
    );
    expect(doc.frontmatter.title).toBe("Before --- after");
    expect(doc.frontmatter.tags).toEqual(["a---b"]);
    expect(doc.body).toBe("Body one");
  });

  test("CRLF line endings still find the closing line", () => {
    const doc = parseMarkdown("---\r\ntitle: T --- x\r\n---\r\n\r\nBody");
    expect(doc.frontmatter.title).toBe("T --- x");
    expect(doc.body).toBe("Body");
  });

  test("a --- line inside the body stays in the body", () => {
    const doc = parseMarkdown("---\ntitle: T\n---\n\nAbove\n\n---\n\nBelow");
    expect(doc.frontmatter.title).toBe("T");
    expect(doc.body).toBe("Above\n\n---\n\nBelow");
  });

  test("--- after U+2028 or U+2029 inside a value does not end the frontmatter", () => {
    for (const sep of ["\u2028", "\u2029"]) {
      const doc = parseMarkdown(
        `---\ntitle: Release${sep}---\ntype: decision\n---\n\nBody`,
      );
      expect(doc.frontmatter.title).toBe(`Release${sep}---`);
      expect(doc.frontmatter.type).toBe("decision");
      expect(doc.body).toBe("Body");
    }
  });
});
