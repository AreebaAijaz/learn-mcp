import type { McpServer } from "@modelcontextprotocol/server";
import { forTenant } from "./db";
import { listProducts, listSuppliers } from "./inventory";
import type { TenantContext } from "./tenant";
import { asData, markdownTable } from "./text";

// Extra 2 (step 21): reference data as RESOURCES. A tool is chosen by the
// model; a resource is attached by the user or the app (an "attach" or "@"
// menu), for example the supplier terms before asking for a reorder plan.
//
// Both depend on the caller's company, so every answer is cacheScope
// "private" with ttlMs 0: no shared cache may hand one company's suppliers or
// catalog to another. The company comes from the verified token only.

export const SUPPLIER_TERMS_URI = "inventory://suppliers/terms";
export const CATALOG_URI = "inventory://products/catalog";
const PRIVATE = { ttlMs: 0, cacheScope: "private" } as const;

export function registerResources(server: McpServer, tenant: TenantContext): void {
  server.registerResource(
    "supplier_terms",
    SUPPLIER_TERMS_URI,
    {
      title: "Supplier terms",
      description: "The signed-in company's suppliers with their lead times, payment terms, contact details and notes, as Markdown. Attach it before planning orders or comparing suppliers.",
      mimeType: "text/markdown",
      cacheHint: PRIVATE,
    },
    async (uri) => {
      const rows = await forTenant(tenant, (db) => listSuppliers(db, tenant.orgId), { readOnly: true });
      const table = rows.map(({ name, lead_time_days, payment_terms, email, phone, notes }) => ({ name, lead_time_days, payment_terms, email, phone, notes }));
      const text = `# Supplier terms\n\n${asData(markdownTable(table))}`;
      return { contents: [{ uri: uri.href, mimeType: "text/markdown", text }] };
    },
  );

  server.registerResource(
    "product_catalog",
    CATALOG_URI,
    {
      title: "Product catalog",
      description: "The signed-in company's product catalog: SKU, name, unit, supplier, unit cost and reorder settings, as Markdown. Attach it before asking about products or prices.",
      mimeType: "text/markdown",
      cacheHint: PRIVATE,
    },
    async (uri) => {
      const rows = await forTenant(tenant, (db) => listProducts(db, tenant.orgId, { limit: 500 }), { readOnly: true });
      const table = rows.map(({ sku, name, unit, supplier, unit_cost, reorder_level, reorder_qty }) => ({ sku, name, unit, supplier, unit_cost, reorder_level, reorder_qty }));
      const text = `# Product catalog (amounts in PKR)\n\n${asData(markdownTable(table))}`;
      return { contents: [{ uri: uri.href, mimeType: "text/markdown", text }] };
    },
  );
}
