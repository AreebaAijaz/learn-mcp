// npm run admin:verify-email -- --email person@example.com            the deployed D1 database
// npm run admin:verify-email -- --email person@example.com --local    the one `npm run dev` uses
//
// Marks one user's email as verified in this step's D1 sign-in database, so they
// can accept an invitation. Run it only after you have confirmed the address
// belongs to that person some other way (see scripts/verify-email-core.ts).
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { verifyEmailSql } from "./verify-email-core.ts";

const arg = (name: string) => {
  const i = process.argv.indexOf(name);
  return i > -1 ? process.argv[i + 1] : undefined;
};
const email = arg("--email");
if (!email) {
  console.error("Usage: npm run admin:verify-email -- --email person@example.com [--local]");
  process.exit(1);
}

let sql: string;
try {
  sql = verifyEmailSql(email);
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
}

// The D1 database this step binds as AUTH_DB, read from wrangler.jsonc so the
// script can never touch another step's sign-in database.
const config = readFileSync("wrangler.jsonc", "utf8");
const database = /"database_name":\s*"(learn-mcp-step-\d{2}-auth)"/.exec(config)?.[1];
if (!database) {
  console.error("Could not find this step's D1 database_name in wrangler.jsonc.");
  process.exit(1);
}

const where = process.argv.includes("--local") ? "--local" : "--remote";
console.log(`Marking ${email} verified in ${database} (${where.slice(2)}).`);
// Run this step's own Wrangler with Node and an argument list: no shell at
// all (not even on Windows), so nothing in the SQL is ever interpreted by one.
execFileSync(process.execPath, ["node_modules/wrangler/bin/wrangler.js", "d1", "execute", database, where, "--command", sql], {
  stdio: "inherit",
});
