// Where the tests' Postgres is. Shared by vitest.config.ts and
// test/global-setup.ts, which both run in Node (not the Workers runtime).
//
// The tests run on a Neon branch that exists ONLY for tests (step-11-test),
// named by TEST_DATABASE_URL in .dev.vars (or the environment, for CI). Each
// run creates its own database inside that branch, applies db/migrations with
// the real runner, and drops it at the end, so the branch is empty again.
//
// The tests create and drop databases, so this file refuses any URL that might
// be a branch you care about. Neon hostnames are endpoint IDs
// (ep-cool-darkness-123456...), not branch names, so the checks are:
//   1. the endpoint must differ from every other database URL in .dev.vars and
//      .env (MIGRATION_DATABASE_URL and the local Hyperdrive string: your dev
//      and step-11 branches);
//   2. the hostname must not mention step-11, step-11-dev, dev, main or prod;
//   3. (in global-setup.ts) the branch's database must have no tables.
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseEnv } from "node:util";

/** Reads KEY=value pairs from a git-ignored file without printing or keeping the rest. */
function readEnvFile(file: string): Record<string, string> {
  const path = resolve(process.cwd(), file);
  if (!existsSync(path)) return {};
  return parseEnv(readFileSync(path, "utf8")) as Record<string, string>;
}

/** ep-cool-darkness-123456-pooler.region.aws.neon.tech -> ep-cool-darkness-123456 */
export function endpointId(hostname: string): string {
  return (hostname.split(".")[0] ?? "").replace(/-pooler$/, "");
}

/** Hostname words that mean "not the test branch". */
const FORBIDDEN_WORDS = new Set(["dev", "main", "prod", "production"]);

/**
 * The test branch's URL, made safe: checked against your other branches, and
 * switched to Neon's DIRECT endpoint (no -pooler). The runner's advisory lock
 * and per-file transactions need one real session, which the pooler doesn't keep.
 */
export function testServerUrl(): string {
  const devVars = readEnvFile(".dev.vars");
  const dotEnv = readEnvFile(".env");
  const raw = process.env.TEST_DATABASE_URL ?? devVars.TEST_DATABASE_URL;
  if (!raw) {
    throw new Error(
      "TEST_DATABASE_URL is not set. Add your empty step-11-test Neon branch's connection string to .dev.vars (see .dev.vars.example).",
    );
  }

  const url = new URL(raw);
  const host = url.hostname.toLowerCase();
  const name = "TEST_DATABASE_URL";

  // 1. Not the same endpoint as any other database you use.
  const others = { ...devVars, ...dotEnv };
  for (const [key, value] of Object.entries(others)) {
    if (key === name || !/^postgres(ql)?:\/\//.test(value)) continue;
    let otherHost: string;
    try {
      otherHost = new URL(value).hostname.toLowerCase();
    } catch {
      continue;
    }
    if (endpointId(otherHost) === endpointId(host)) {
      throw new Error(
        `${name} points at the same Neon endpoint as ${key}. The tests create and drop databases, so they only run on the step-11-test branch. Use that branch's connection string.`,
      );
    }
  }

  // 2. A hostname that names a real branch.
  const words = host.split(/[-.]/);
  const namesOtherStep = /step-?11/.test(host) && !/step-?11-?test/.test(host);
  if (namesOtherStep || words.some((w) => FORBIDDEN_WORDS.has(w))) {
    throw new Error(
      `${name}'s host (${host}) looks like the step-11, step-11-dev or production branch. The tests only run on the step-11-test branch.`,
    );
  }

  // The branch's own database must not be one a test run made.
  if (/^\/(test|scratch)_/.test(url.pathname)) {
    throw new Error(`${name} names a test-run database (${url.pathname.slice(1)}). Point it at the branch's main database.`);
  }

  url.hostname = url.hostname.replace(/^([^.]+)-pooler\./, "$1.");
  // Neon's strings say sslmode=require, which pg already treats as verify-full
  // (check the certificate and host) and warns about. Say what we mean.
  if (url.searchParams.get("sslmode") === "require") url.searchParams.set("sslmode", "verify-full");
  return url.toString();
}

/**
 * This run's database: test_<time>_<pid>, so two runs never share one. Kept in
 * process.env so the config and the global setup (same process) agree, even if
 * the config is evaluated more than once.
 */
export function testDatabaseName(): string {
  process.env.TEST_DATABASE_NAME ??= `test_${Date.now()}_${process.pid}`;
  const name = process.env.TEST_DATABASE_NAME;
  if (!/^test_\d+_\d+$/.test(name)) throw new Error(`Unexpected test database name: ${name}`);
  return name;
}

/**
 * This run's SECOND database, standing in for the enterprise company's own
 * database (TENANCY.md): test_<time>_<pid>_ent, on the same empty test branch,
 * so the dedicated tier is tested without another Neon branch or project. The
 * Worker reaches it through HYPERDRIVE_ENTERPRISE, exactly as in production.
 */
export function enterpriseDatabaseName(): string {
  return `${testDatabaseName()}_ent`;
}

/** The test branch's URL with its database swapped for `database`. */
export function databaseUrl(database: string): string {
  const u = new URL(testServerUrl());
  u.pathname = `/${database}`;
  return u.toString();
}

/** The least-privilege role the Worker connects as (db/migrations/0005). */
export const CONNECTOR_ROLE = "stockroom_app";

/**
 * A random password for the connector role, new for each run. The global setup
 * sets it on the test branch, and the Worker under test connects with it, so
 * the tests exercise the real role's rights, and no password is ever written
 * to a file. Kept in process.env so the config and the global setup (same
 * process) agree.
 */
export function connectorPassword(): string {
  process.env.TEST_CONNECTOR_PASSWORD ??= [...crypto.getRandomValues(new Uint8Array(32))]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  const password = process.env.TEST_CONNECTOR_PASSWORD;
  if (!/^[0-9a-f]{64}$/.test(password)) throw new Error("Unexpected connector password format.");
  return password;
}

/**
 * The run's database as the connector role: what the Worker's HYPERDRIVE
 * binding points at in the tests. Same test branch, same database; only the
 * user and password differ from the owner's URL.
 */
export function connectorUrl(database: string): string {
  const u = new URL(databaseUrl(database));
  u.username = CONNECTOR_ROLE;
  u.password = connectorPassword();
  return u.toString();
}
