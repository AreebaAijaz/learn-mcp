// ⚠️ A DELIBERATELY BAD tool, kept only to compare with create_note in
// server.ts. It is never registered on the live server (nothing imports it).
// See tool-design-comparison.md for why each choice here hurts.

import type { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";

export function registerBadNoteTool(server: McpServer): void {
  server.registerTool(
    // Vague name: "do" what? "data"? Nothing matches a user's words.
    "do_data",
    {
      // No title, no description, no annotations.
      // Loose schema: any string, any length, no required fields, a free-form
      // "action" that mixes reads and writes in one tool.
      inputSchema: z.object({
        action: z.string().optional(),
        x: z.string().optional(),
        y: z.any().optional(),
      }),
    },
    async ({ action, x, y }) => {
      if (action === "save") {
        await env.NOTES.put(`note:${x}`, String(y));
        return { content: [{ type: "text", text: "ok" }] }; // no ID, no detail
      }
      if (action === "get") {
        const v = await env.NOTES.get(`note:${x}`);
        return { content: [{ type: "text", text: String(v) }] }; // "null" on a miss
      }
      // An opaque error the model can't act on.
      throw new Error("ERR_BAD_ACTION");
    },
  );
}
