// npm run db:sql -- db/anomalies.sql
//
// Runs a .sql file one statement at a time against MIGRATION_DATABASE_URL (from
// your git-ignored .env) and prints each result as a table, for exploring a
// branch without psql. The `-- ` comment lines just above a statement are
// printed as its heading. A failing statement prints its error and the run goes
// on, so a file can show a statement that SHOULD fail (wrap it in a SAVEPOINT
// if it runs inside a transaction).
//
// Statements are split at a ';' at the end of a line, so keep each statement's
// ';' at the end of its last line and never inside a string.
import { readFile } from "node:fs/promises";
import pg, { Client } from "pg";
import { withVerifiedTls } from "./migration-files.ts";

// Print values as Postgres stores them. By default pg turns a `date` into a
// JavaScript Date at LOCAL midnight, so on a machine in UTC+5, 2026-01-01
// prints as 2025-12-31T19:00:00Z. And count(*) is a bigint, which pg returns
// as a string to avoid losing precision; these counts are small, so a number is fine.
pg.types.setTypeParser(pg.types.builtins.DATE, (value) => value);
pg.types.setTypeParser(pg.types.builtins.INT8, (value) => Number(value));

const file = process.argv[2];
const url = process.env.MIGRATION_DATABASE_URL;
if (!file || !url) {
  console.error(!file ? "Usage: npm run db:sql -- <file.sql>" : "MIGRATION_DATABASE_URL is not set. Copy .env.example to .env.");
  process.exit(1);
}

console.log(`Database: ${new URL(url).hostname}  File: ${file}\n`);
const chunks = (await readFile(file, "utf8")).split(/;[ \t]*\r?\n/);

const client = new Client({ connectionString: withVerifiedTls(url), connectionTimeoutMillis: 20_000 });
client.on("error", (err) => console.error("postgres client error:", err.message));
try {
  await client.connect();
} catch (err) {
  console.error(`Could not connect to ${new URL(url).hostname}: ${err instanceof Error ? err.message : err}`);
  process.exit(1);
}
try {
  for (const chunk of chunks) {
    const lines = chunk.split(/\r?\n/);
    const heading = lines.filter((l) => l.trim().startsWith("--")).map((l) => l.trim().replace(/^--\s?/, ""));
    const sql = lines.filter((l) => !l.trim().startsWith("--")).join("\n").trim();
    if (!sql) continue;
    if (heading.length) console.log(heading.join("\n"));
    console.log(`> ${sql.split("\n")[0]}${sql.includes("\n") ? " ..." : ""}`);
    try {
      const result = await client.query(sql);
      if (result.rows.length) console.table(result.rows);
      else console.log(`  ${result.command}${result.rowCount === null ? "" : ` ${result.rowCount}`}`);
    } catch (err) {
      console.log(`  ERROR: ${err instanceof Error ? err.message : err}`);
    }
    console.log();
  }
} finally {
  await client.end();
}
