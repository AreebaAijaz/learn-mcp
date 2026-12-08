import type { McpServer } from "@modelcontextprotocol/server";
import { forTenant } from "./db";
import { describeSchema, schemaMarkdown } from "./sales";
import type { TenantContext } from "./tenant";

// Resources are the second MCP primitive. A tool is chosen by the MODEL; a
// resource is chosen by the APP or the USER, who attaches it to the
// conversation (for example from an "attach" or "@" menu). schema://sales
// lets a person attach the database design on purpose, for example before
// asking the model to explain it, instead of hoping it calls describe_schema.

export const SCHEMA_URI = "schema://sales";

/**
 * `tenant` is the request's tenant context. The schema reads only Postgres's
 * catalog, never company rows, but it still goes through forTenant like every
 * other query, so there is exactly one way into a database, and a dedicated
 * company reads its own database's catalog.
 */
export function registerResources(server: McpServer, tenant: TenantContext): void {
  server.registerResource(
    "sales_schema",
    SCHEMA_URI,
    {
      title: "Sales database schema",
      description:
        "The sales database design as Markdown: every table, column, key and constraint, including the original flat spreadsheet table. Attach it before asking about the schema or normalization.",
      mimeType: "text/markdown",
      // The schema is the same for every company and holds no company's rows:
      // every tenant database runs the same migrations (npm run db:migrate:all,
      // which also fails if they end at different versions). So a shared cache
      // may keep it for a minute. (A result that depends on the caller would
      // have to be private.)
      cacheHint: { ttlMs: 60_000, cacheScope: "public" },
    },
    async (uri) => {
      const text = schemaMarkdown(await forTenant(tenant, (db) => describeSchema(db), { readOnly: true }));
      return { contents: [{ uri: uri.href, mimeType: "text/markdown", text }] };
    },
  );
}
