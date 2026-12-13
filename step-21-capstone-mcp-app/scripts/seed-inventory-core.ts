// Sample inventory data for Stockroom Inventory's two sample companies, used by
// scripts/seed-inventory.ts (and by the tests, inside a rolled-back transaction).
// It runs no BEGIN or COMMIT itself: the caller decides. It MUST run inside a
// transaction, because the company is set with a LOCAL setting (as forTenant does).
//
// The two companies get DIFFERENT data on purpose, so a cross-tenant leak is
// easy to see: company A is an electrical wholesaler in Lahore, company B a
// grocery wholesaler in Karachi. Every value goes in as a parameter.

export interface SeedClient {
  query(text: string, values?: unknown[]): Promise<{ rows: Array<Record<string, unknown>>; rowCount: number | null }>;
}

interface SupplierSeed {
  name: string;
  email: string;
  phone: string;
  leadTimeDays: number;
  paymentTerms: string;
  notes: string;
}

interface ProductSeed {
  sku: string;
  name: string;
  unit: string;
  supplier: string;
  unitCost: number;
  reorderLevel: number;
  reorderQty: number;
  /** Received 30 days ago. */
  opening: number;
  /** Sold since, in three lots. */
  sold: number;
}

interface OrderSeed {
  supplier: string;
  status: "draft" | "approved" | "received" | "cancelled";
  notes: string;
  lines: Array<[sku: string, quantity: number]>;
  daysAgo: number;
}

export interface Dataset {
  label: string;
  suppliers: SupplierSeed[];
  products: ProductSeed[];
  orders: OrderSeed[];
  playbook: { approvalThreshold: number; rules: string[]; approvers: string[] };
}

/** Who the seed says created its rows (a Better Auth user ID is never needed: D1 has no FK here). */
const SEEDED_BY = "seed";

export const DATASETS: Record<"a" | "b", Dataset> = {
  a: {
    label: "Company A (electrical wholesaler, Lahore)",
    suppliers: [
      { name: "Pak Cables Ltd", email: "orders@pakcables.example", phone: "+92 42 3500 1100", leadTimeDays: 5, paymentTerms: "30 days net", notes: "Minimum order PKR 50,000. Delivers Tuesdays and Fridays." },
      { name: "Fast Electric Traders", email: "sales@fastelectric.example", phone: "+92 42 3711 2200", leadTimeDays: 3, paymentTerms: "Cash on delivery", notes: "Breakers and switches. Call before 11am for next-day delivery." },
      { name: "Lahore Fittings Co", email: "info@lahorefittings.example", phone: "+92 42 3622 3300", leadTimeDays: 10, paymentTerms: "15 days net", notes: "Lights and fittings, imported stock: lead time can slip in Ramadan." },
    ],
    products: [
      { sku: "CBL-25-RED", name: "Copper cable 2.5 mm, red, 90 m coil", unit: "coil", supplier: "Pak Cables Ltd", unitCost: 14500, reorderLevel: 20, reorderQty: 40, opening: 60, sold: 45 },
      { sku: "CBL-25-BLK", name: "Copper cable 2.5 mm, black, 90 m coil", unit: "coil", supplier: "Pak Cables Ltd", unitCost: 14500, reorderLevel: 20, reorderQty: 40, opening: 55, sold: 22 },
      { sku: "CBL-40-RED", name: "Copper cable 4 mm, red, 90 m coil", unit: "coil", supplier: "Pak Cables Ltd", unitCost: 22800, reorderLevel: 10, reorderQty: 20, opening: 25, sold: 18 },
      { sku: "MCB-16A", name: "Miniature circuit breaker 16 A, single pole", unit: "each", supplier: "Fast Electric Traders", unitCost: 650, reorderLevel: 100, reorderQty: 200, opening: 300, sold: 140 },
      { sku: "MCB-32A", name: "Miniature circuit breaker 32 A, double pole", unit: "each", supplier: "Fast Electric Traders", unitCost: 1450, reorderLevel: 50, reorderQty: 100, opening: 120, sold: 88 },
      { sku: "SW-1G-WHT", name: "One-gang switch, white", unit: "box", supplier: "Fast Electric Traders", unitCost: 2400, reorderLevel: 30, reorderQty: 60, opening: 80, sold: 31 },
      { sku: "LED-18W", name: "LED panel light 18 W, round", unit: "each", supplier: "Lahore Fittings Co", unitCost: 890, reorderLevel: 150, reorderQty: 300, opening: 400, sold: 310 },
      { sku: "LED-TUBE-4", name: "LED tube light 4 ft, 20 W", unit: "each", supplier: "Lahore Fittings Co", unitCost: 520, reorderLevel: 200, reorderQty: 400, opening: 500, sold: 190 },
      { sku: "FAN-56-BRN", name: "Ceiling fan 56 inch, brown", unit: "each", supplier: "Lahore Fittings Co", unitCost: 8900, reorderLevel: 15, reorderQty: 30, opening: 40, sold: 33 },
      { sku: "DB-8WAY", name: "Distribution board, 8-way", unit: "each", supplier: "Fast Electric Traders", unitCost: 3200, reorderLevel: 10, reorderQty: 25, opening: 30, sold: 12 },
    ],
    orders: [
      { supplier: "Pak Cables Ltd", status: "received", notes: "Monthly cable top-up.", lines: [["CBL-25-BLK", 20], ["CBL-40-RED", 10]], daysAgo: 20 },
      { supplier: "Fast Electric Traders", status: "approved", notes: "Breakers for the DHA site order.", lines: [["MCB-32A", 100]], daysAgo: 3 },
      { supplier: "Lahore Fittings Co", status: "draft", notes: "Panel lights running low before summer.", lines: [["LED-18W", 300], ["FAN-56-BRN", 30]], daysAgo: 1 },
      { supplier: "Fast Electric Traders", status: "cancelled", notes: "Duplicate of an earlier order.", lines: [["SW-1G-WHT", 60]], daysAgo: 12 },
    ],
    playbook: {
      approvalThreshold: 250000,
      rules: [
        "Reorder cable in full coils only, and combine colours into one Pak Cables order to meet the PKR 50,000 minimum.",
        "Order lights and fans 10 days ahead of need: Lahore Fittings has the longest lead time.",
        "Never let breakers (MCB-16A, MCB-32A) fall below the reorder level: site contractors buy them in bulk.",
      ],
      approvers: ["Store manager (manager role)", "Owner for orders above PKR 250,000"],
    },
  },
  b: {
    label: "Company B (grocery wholesaler, Karachi)",
    suppliers: [
      { name: "Mehran Rice Mills", email: "dispatch@mehranrice.example", phone: "+92 21 3456 7000", leadTimeDays: 7, paymentTerms: "45 days net", notes: "Rice by the 25 kg bag. Price changes after each harvest." },
      { name: "Indus Edible Oils", email: "orders@indusoils.example", phone: "+92 21 3567 8100", leadTimeDays: 4, paymentTerms: "30 days net", notes: "Oil and ghee. Full truck discount above 200 cartons." },
      { name: "Karachi Spice House", email: "trade@spicehouse.example", phone: "+92 21 3678 9200", leadTimeDays: 2, paymentTerms: "Cash on delivery", notes: "Spices and pulses, small lots, very fast delivery." },
    ],
    products: [
      { sku: "RICE-SELLA-25", name: "Sella basmati rice, 25 kg bag", unit: "bag", supplier: "Mehran Rice Mills", unitCost: 9800, reorderLevel: 60, reorderQty: 120, opening: 200, sold: 150 },
      { sku: "RICE-BROKEN-25", name: "Broken rice, 25 kg bag", unit: "bag", supplier: "Mehran Rice Mills", unitCost: 5200, reorderLevel: 40, reorderQty: 80, opening: 100, sold: 35 },
      { sku: "OIL-5L", name: "Cooking oil, 5 litre tin", unit: "tin", supplier: "Indus Edible Oils", unitCost: 2650, reorderLevel: 120, reorderQty: 240, opening: 300, sold: 210 },
      { sku: "GHEE-1KG", name: "Banaspati ghee, 1 kg pack (carton of 12)", unit: "carton", supplier: "Indus Edible Oils", unitCost: 6100, reorderLevel: 50, reorderQty: 100, opening: 150, sold: 60 },
      { sku: "DAL-MASOOR-5", name: "Masoor dal, 5 kg bag", unit: "bag", supplier: "Karachi Spice House", unitCost: 1650, reorderLevel: 80, reorderQty: 150, opening: 200, sold: 135 },
      { sku: "DAL-CHANA-5", name: "Chana dal, 5 kg bag", unit: "bag", supplier: "Karachi Spice House", unitCost: 1400, reorderLevel: 80, reorderQty: 150, opening: 180, sold: 70 },
      { sku: "CHILLI-1KG", name: "Red chilli powder, 1 kg", unit: "pack", supplier: "Karachi Spice House", unitCost: 1250, reorderLevel: 40, reorderQty: 100, opening: 120, sold: 95 },
      { sku: "SALT-800G", name: "Iodised salt, 800 g (carton of 24)", unit: "carton", supplier: "Karachi Spice House", unitCost: 1900, reorderLevel: 30, reorderQty: 60, opening: 90, sold: 40 },
    ],
    orders: [
      { supplier: "Mehran Rice Mills", status: "received", notes: "Post-harvest restock.", lines: [["RICE-SELLA-25", 120]], daysAgo: 25 },
      { supplier: "Indus Edible Oils", status: "draft", notes: "Check the full-truck discount before approving.", lines: [["OIL-5L", 240], ["GHEE-1KG", 50]], daysAgo: 2 },
      { supplier: "Karachi Spice House", status: "approved", notes: "Weekly spices.", lines: [["CHILLI-1KG", 100], ["DAL-MASOOR-5", 150]], daysAgo: 1 },
    ],
    playbook: {
      approvalThreshold: 500000,
      rules: [
        "Rice: keep at least two weeks of sales on hand; prices rise after the harvest window closes.",
        "Oil and ghee: combine into one Indus order of 200+ cartons when possible for the full-truck discount.",
        "Spices and pulses: order little and often; Karachi Spice House delivers in two days.",
      ],
      approvers: ["Warehouse manager (manager role)"],
    },
  },
};

/** The two sample companies (Better Auth organization IDs; not secrets). */
export const SAMPLE_COMPANIES: Array<{ orgId: string; dataset: "a" | "b" }> = [
  { orgId: "2nNybyMjTrNxxmBWq4NGRYCWRkYA2wRp", dataset: "a" },
  { orgId: "H4NubsUYa93kWlcZYpFRY1pikBh1lHZ0", dataset: "b" },
];

const ORG_ID = /^[A-Za-z0-9_-]{1,64}$/;

async function setTenant(client: SeedClient, orgId: string): Promise<void> {
  await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
  const { rows } = await client.query("SELECT current_setting('app.tenant_id', true) AS tenant");
  if (rows[0]?.tenant !== orgId) throw new Error("seedInventory must run inside a transaction (BEGIN ... COMMIT).");
}

/** Loads one dataset into one company. Refuses a company that already has inventory data. */
export async function seedInventory(client: SeedClient, orgId: string, data: Dataset): Promise<Record<string, number>> {
  if (!ORG_ID.test(orgId)) throw new Error(`"${orgId}" doesn't look like a company ID.`);
  await setTenant(client, orgId);
  const existing = await client.query("SELECT count(*)::int AS n FROM inventory.suppliers WHERE org_id = $1", [orgId]);
  if (Number(existing.rows[0]?.n) > 0) throw new Error(`Company ${orgId} already has inventory data, so nothing was added.`);

  const supplierIds = new Map<string, number>();
  for (const s of data.suppliers) {
    const { rows } = await client.query(
      `INSERT INTO inventory.suppliers (org_id, name, email, phone, lead_time_days, payment_terms, notes)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING supplier_id`,
      [orgId, s.name, s.email, s.phone, s.leadTimeDays, s.paymentTerms, s.notes],
    );
    supplierIds.set(s.name, Number(rows[0]!.supplier_id));
  }

  const productIds = new Map<string, number>();
  let movements = 0;
  for (const p of data.products) {
    const { rows } = await client.query(
      `INSERT INTO inventory.products (org_id, sku, name, unit, supplier_id, unit_cost, reorder_level, reorder_qty)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING product_id`,
      [orgId, p.sku, p.name, p.unit, supplierIds.get(p.supplier), p.unitCost, p.reorderLevel, p.reorderQty],
    );
    const productId = Number(rows[0]!.product_id);
    productIds.set(p.sku, productId);
    // An opening receipt 30 days ago, then the sales in three lots.
    await client.query(
      `INSERT INTO inventory.stock_movements (org_id, product_id, kind, quantity, reason, created_by, created_at)
       VALUES ($1, $2, 'receipt', $3, 'Opening stock', $4, now() - interval '30 days')`,
      [orgId, productId, p.opening, SEEDED_BY],
    );
    movements++;
    const lots = [Math.ceil(p.sold / 3), Math.ceil(p.sold / 3), p.sold - 2 * Math.ceil(p.sold / 3)];
    for (const [i, lot] of lots.entries()) {
      if (lot <= 0) continue;
      await client.query(
        `INSERT INTO inventory.stock_movements (org_id, product_id, kind, quantity, created_by, created_at)
         VALUES ($1, $2, 'sale', $3, $4, now() - make_interval(days => $5))`,
        [orgId, productId, -lot, SEEDED_BY, 20 - i * 8],
      );
      movements++;
    }
  }

  let lines = 0;
  for (const o of data.orders) {
    const approved = o.status === "approved" || o.status === "received";
    const { rows } = await client.query(
      `INSERT INTO inventory.purchase_orders
         (org_id, supplier_id, status, notes, created_by, created_at, approved_by, approved_at, cancelled_by, cancelled_at)
       VALUES ($1, $2, $3, $4, $5, now() - make_interval(days => $6),
               $7, CASE WHEN $7::text IS NULL THEN NULL ELSE now() - make_interval(days => $6) + interval '2 hours' END,
               $8, CASE WHEN $8::text IS NULL THEN NULL ELSE now() - make_interval(days => $6) + interval '1 day' END)
       RETURNING po_id`,
      [orgId, supplierIds.get(o.supplier), o.status, o.notes, SEEDED_BY, o.daysAgo, approved ? SEEDED_BY : null, o.status === "cancelled" ? SEEDED_BY : null],
    );
    const poId = Number(rows[0]!.po_id);
    for (const [i, [sku, quantity]] of o.lines.entries()) {
      const product = data.products.find((p) => p.sku === sku)!;
      await client.query(
        `INSERT INTO inventory.purchase_order_lines (org_id, po_id, line_no, product_id, quantity, unit_cost)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [orgId, poId, i + 1, productIds.get(sku), quantity, product.unitCost],
      );
      lines++;
      if (o.status === "received") {
        await client.query(
          `INSERT INTO inventory.stock_movements (org_id, product_id, kind, quantity, reason, po_id, created_by, created_at)
           VALUES ($1, $2, 'receipt', $3, 'Delivery received', $4, $5, now() - make_interval(days => $6) + interval '5 days')`,
          [orgId, productIds.get(sku), quantity, poId, SEEDED_BY, o.daysAgo],
        );
        movements++;
      }
    }
  }

  await client.query(
    `INSERT INTO inventory.reorder_playbook (org_id, approval_threshold, reorder_rules, approvers, updated_by)
     VALUES ($1, $2, $3::jsonb, $4::jsonb, $5)`,
    [orgId, data.playbook.approvalThreshold, JSON.stringify(data.playbook.rules), JSON.stringify(data.playbook.approvers), SEEDED_BY],
  );

  return {
    suppliers: data.suppliers.length,
    products: data.products.length,
    stock_movements: movements,
    purchase_orders: data.orders.length,
    purchase_order_lines: lines,
    reorder_playbook: 1,
  };
}
