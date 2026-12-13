import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseMigrationFile, type Migration } from "./migrate-core.ts";

/** Where the Neon migrations live. (D1's auth migrations stay in migrations/, run by Wrangler.) */
export const MIGRATIONS_DIR = "db/migrations";

/**
 * Neon's strings say sslmode=require, which pg already treats as verify-full
 * (check the certificate and the host) and prints a warning about. Say what we mean.
 */
export function withVerifiedTls(url: string): string {
  const u = new URL(url);
  if (u.searchParams.get("sslmode") === "require") u.searchParams.set("sslmode", "verify-full");
  return u.toString();
}

/** Reads every .sql file in the folder. Node only: the Workers runtime has no file system. */
export async function readMigrationDir(dir: string = MIGRATIONS_DIR): Promise<Migration[]> {
  const files = (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort();
  return Promise.all(files.map(async (f) => parseMigrationFile(f, await readFile(join(dir, f), "utf8"))));
}
