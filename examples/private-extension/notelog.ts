/**
 * A private extension that lives outside the agent-memory package: short log notes in their own
 * table. In a real project this file sits in that project's repo and imports the type from the
 * package: `import type { Extension } from "agent-memory";`.
 */
import type { Extension } from "../../src/index.ts";

export const notelog: Extension = {
  name: "notelog",
  version: "1.0.0",
  description: "Example private extension: short log notes in their own table",

  knowledgeTypes: [
    { type: "lognote", dir: "episodic/lognotes", v1Type: "episodic", idPrefix: "log" },
  ],

  schema: {
    table: "notelog_meta",
    columns: [{ name: "text", type: "TEXT" }],
  },

  tools: [
    {
      name: "notelog_add",
      description: "Add a log note: notelog_add --text <text>",
      inputSchema: {
        type: "object",
        properties: { text: { type: "string" } },
        required: ["text"],
      },
      async handler(input, ctx) {
        const { text } = input as { text?: string };
        if (!text || text === "true") throw new Error("notelog_add needs --text <text>");
        const id = await ctx.memory.store({
          title: text.slice(0, 60),
          type: "lognote",
          content: text,
          tags: ["notelog"],
        });
        ctx.db.run("INSERT INTO notelog_meta (entry_id, text) VALUES (?, ?)", [id, text]);
        await ctx.memory.setExtensionData(id, "notelog", { text });
        return { id, text };
      },
    },
    {
      name: "notelog_list",
      description: "List all log notes, oldest first",
      inputSchema: { type: "object", properties: {} },
      async handler(_input, ctx) {
        return ctx.db.all<{ id: string; text: string }>(
          "SELECT entry_id AS id, text FROM notelog_meta ORDER BY rowid",
        );
      },
    },
  ],
};
