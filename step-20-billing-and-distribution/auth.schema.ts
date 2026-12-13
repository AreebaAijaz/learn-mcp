/**
 * For Better Auth's CLI only: `npx auth generate --config auth.schema.ts`.
 *
 * The CLI loads this file in Node to see which plugins are on, and writes the
 * SQL for their tables. It compares against an EMPTY in-memory SQLite database
 * (D1 speaks SQLite), so the output is the full schema, never a diff against
 * your real D1. The other values are placeholders; the Worker builds the real
 * instance in src/auth-instance.ts.
 * Never import this file from the Worker.
 */
import { DatabaseSync } from "node:sqlite";
import { createAuth } from "./src/auth";

export const auth = createAuth({
  baseURL: "http://localhost:8787",
  secret: "schema-generation-only-not-a-real-secret",
  // Not D1, but the same SQL dialect. createAuth's type asks for D1Database;
  // Better Auth accepts either, so the cast is safe here and only here.
  db: new DatabaseSync(":memory:") as unknown as D1Database,
});
