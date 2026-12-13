import type { Db } from "./db";

// Stockroom Inventory's queries (step 21). Every function takes a Db from
// forTenant(), so each runs inside ONE transaction with the caller's company
// set for row-level security (db/migrations/0021_inventory.sql). Each query
// ALSO filters on org_id = $1: two guards, so a forgotten filter still shows
// one company only. Values are always parameters, never pasted into SQL.
//
// Money is returned as text with two decimals (numeric -> text), so no float
// rounding reaches the model or a widget. Stock on hand is the SUM of the
// product's ledger rows; nothing stores a quantity that could drift.

/** A recoverable mistake in the caller's input: the tool returns the message as is. */
export class InventoryInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InventoryInputError";
  }
}

export type StockStatus = "ok" | "low" | "out";

export interface StockRow {
  [key: string]: string | number | null;
  product_id: number;
  sku: string;
  name: string;
  unit: string;
  supplier_id: number;
  supplier: string;
  lead_time_days: number;
  on_hand: number;
  reorder_level: number;
  reorder_qty: number;
  status: StockStatus;
  unit_cost: string;
  stock_value: string;
}

// The stock of every product, from the ledger. LEFT JOIN, so a product with no
// movements yet shows 0 on hand.
const STOCK_SQL = `
  SELECT p.product_id, p.sku, p.name, p.unit, p.supplier_id, s.name AS supplier, s.lead_time_days,
         COALESCE(m.on_hand, 0)::int AS on_hand, p.reorder_level, p.reorder_qty,
         CASE WHEN COALESCE(m.on_hand, 0) <= 0 THEN 'out'
              WHEN COALESCE(m.on_hand, 0) <= p.reorder_level THEN 'low'
              ELSE 'ok' END AS status,
         p.unit_cost::text AS unit_cost,
         (GREATEST(COALESCE(m.on_hand, 0), 0) * p.unit_cost)::numeric(14,2)::text AS stock_value
    FROM inventory.products p
    JOIN inventory.suppliers s ON s.org_id = p.org_id AND s.supplier_id = p.supplier_id
    LEFT JOIN (SELECT org_id, product_id, sum(quantity) AS on_hand
                 FROM inventory.stock_movements WHERE org_id = $1
                GROUP BY org_id, product_id) m
           ON m.org_id = p.org_id AND m.product_id = p.product_id
   WHERE p.org_id = $1`;

/** Stock levels, lowest cover first, optionally only products at or below their reorder level. */
export async function stockLevels(db: Db, orgId: string, opts: { lowOnly?: boolean; search?: string; limit: number }): Promise<StockRow[]> {
  return db.query<StockRow>(
    `SELECT * FROM (${STOCK_SQL}) x
      WHERE ($2::boolean IS NOT TRUE OR status <> 'ok')
        AND ($3::text IS NULL OR name ILIKE '%' || $3 || '%' OR sku ILIKE '%' || $3 || '%')
      ORDER BY CASE status WHEN 'out' THEN 0 WHEN 'low' THEN 1 ELSE 2 END,
               on_hand::numeric / GREATEST(reorder_level, 1), sku
      LIMIT $4`,
    [orgId, opts.lowOnly ?? false, opts.search ?? null, opts.limit],
  );
}

export interface ProductRow {
  [key: string]: string | number | null;
  product_id: number;
  sku: string;
  name: string;
  unit: string;
  supplier_id: number;
  supplier: string;
  unit_cost: string;
  reorder_level: number;
  reorder_qty: number;
}

/** The product catalog: what is stocked, from whom, at what cost, and its reorder settings. */
export async function listProducts(db: Db, orgId: string, opts: { search?: string; supplierId?: number; limit: number }): Promise<ProductRow[]> {
  return db.query<ProductRow>(
    `SELECT p.product_id, p.sku, p.name, p.unit, p.supplier_id, s.name AS supplier,
            p.unit_cost::text AS unit_cost, p.reorder_level, p.reorder_qty
       FROM inventory.products p
       JOIN inventory.suppliers s ON s.org_id = p.org_id AND s.supplier_id = p.supplier_id
      WHERE p.org_id = $1
        AND ($2::text IS NULL OR p.name ILIKE '%' || $2 || '%' OR p.sku ILIKE '%' || $2 || '%')
        AND ($3::int IS NULL OR p.supplier_id = $3)
      ORDER BY p.sku
      LIMIT $4`,
    [orgId, opts.search ?? null, opts.supplierId ?? null, opts.limit],
  );
}

export interface SupplierRow {
  [key: string]: string | number | null;
  supplier_id: number;
  name: string;
  email: string | null;
  phone: string | null;
  lead_time_days: number;
  payment_terms: string;
  notes: string;
  products: number;
  open_orders: number;
}

/** Suppliers with how many products they supply and how many orders are open with them. */
export async function listSuppliers(db: Db, orgId: string): Promise<SupplierRow[]> {
  return db.query<SupplierRow>(
    `SELECT s.supplier_id, s.name, s.email, s.phone, s.lead_time_days, s.payment_terms, s.notes,
            (SELECT count(*) FROM inventory.products p WHERE p.org_id = s.org_id AND p.supplier_id = s.supplier_id)::int AS products,
            (SELECT count(*) FROM inventory.purchase_orders o
              WHERE o.org_id = s.org_id AND o.supplier_id = s.supplier_id AND o.status IN ('draft', 'approved'))::int AS open_orders
       FROM inventory.suppliers s
      WHERE s.org_id = $1
      ORDER BY s.name`,
    [orgId],
  );
}

// --- Purchase orders ---------------------------------------------------------------

export const PO_STATUSES = ["draft", "approved", "received", "cancelled"] as const;
export type PoStatus = (typeof PO_STATUSES)[number];

export interface PoLine {
  [key: string]: string | number | null;
  line_no: number;
  sku: string;
  name: string;
  quantity: number;
  unit_cost: string;
  line_total: string;
}

export interface PurchaseOrder {
  po_id: number;
  supplier_id: number;
  supplier: string;
  status: PoStatus;
  notes: string;
  created_by: string;
  created_at: string;
  approved_by: string | null;
  approved_at: string | null;
  cancelled_by: string | null;
  cancelled_at: string | null;
  total: string;
  lines: PoLine[];
}

const iso = (column: string) => `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`;

/** One purchase order with its lines and total, or null if this company has no such order. */
export async function getPurchaseOrder(db: Db, orgId: string, poId: number): Promise<PurchaseOrder | null> {
  const head = await db.query<Omit<PurchaseOrder, "lines" | "total">>(
    `SELECT o.po_id, o.supplier_id, s.name AS supplier, o.status, o.notes, o.created_by,
            ${iso("o.created_at")} AS created_at, o.approved_by, ${iso("o.approved_at")} AS approved_at,
            o.cancelled_by, ${iso("o.cancelled_at")} AS cancelled_at
       FROM inventory.purchase_orders o
       JOIN inventory.suppliers s ON s.org_id = o.org_id AND s.supplier_id = o.supplier_id
      WHERE o.org_id = $1 AND o.po_id = $2`,
    [orgId, poId],
  );
  if (!head[0]) return null;
  const lines = await db.query<PoLine>(
    `SELECT l.line_no, p.sku, p.name, l.quantity, l.unit_cost::text AS unit_cost,
            (l.quantity * l.unit_cost)::numeric(14,2)::text AS line_total
       FROM inventory.purchase_order_lines l
       JOIN inventory.products p ON p.org_id = l.org_id AND p.product_id = l.product_id
      WHERE l.org_id = $1 AND l.po_id = $2
      ORDER BY l.line_no`,
    [orgId, poId],
  );
  const total = lines.reduce((sum, l) => sum + Math.round(Number(l.line_total) * 100), 0);
  return { ...head[0], lines, total: (total / 100).toFixed(2) };
}

export interface PoSummary {
  [key: string]: string | number | null;
  po_id: number;
  supplier: string;
  status: string;
  created_at: string;
  lines: number;
  total: string;
  notes: string;
}

/** Recent purchase orders, newest first, optionally one status. */
export async function listPurchaseOrders(db: Db, orgId: string, opts: { status?: PoStatus; limit: number }): Promise<PoSummary[]> {
  return db.query<PoSummary>(
    `SELECT o.po_id, s.name AS supplier, o.status, ${iso("o.created_at")} AS created_at,
            count(l.line_no)::int AS lines, COALESCE(sum(l.quantity * l.unit_cost), 0)::numeric(14,2)::text AS total, o.notes
       FROM inventory.purchase_orders o
       JOIN inventory.suppliers s ON s.org_id = o.org_id AND s.supplier_id = o.supplier_id
       LEFT JOIN inventory.purchase_order_lines l ON l.org_id = o.org_id AND l.po_id = o.po_id
      WHERE o.org_id = $1 AND ($2::text IS NULL OR o.status = $2)
      GROUP BY o.po_id, s.name, o.status, o.created_at, o.notes
      ORDER BY o.created_at DESC, o.po_id DESC
      LIMIT $3`,
    [orgId, opts.status ?? null, opts.limit],
  );
}

/**
 * Creates a DRAFT purchase order for one supplier. Every product must belong
 * to this company AND be supplied by that supplier; each line copies the
 * product's current unit cost, so a later price change doesn't rewrite it.
 */
export async function createPurchaseOrder(
  db: Db,
  orgId: string,
  userId: string,
  input: { supplier_id: number; lines: Array<{ sku: string; quantity: number }>; notes: string },
): Promise<number> {
  const supplier = await db.query<{ name: string }>("SELECT name FROM inventory.suppliers WHERE org_id = $1 AND supplier_id = $2", [orgId, input.supplier_id]);
  // Another company's supplier looks exactly like a missing one.
  if (!supplier[0]) throw new InventoryInputError(`There is no supplier ${input.supplier_id} in this company. Use list_suppliers to find the right supplier_id.`);
  const skus = input.lines.map((l) => l.sku);
  if (new Set(skus).size !== skus.length) throw new InventoryInputError("Each product may appear only once on an order. Add the quantities together.");
  const products = await db.query<{ product_id: number; sku: string; supplier_id: number; unit_cost: string }>(
    "SELECT product_id, sku, supplier_id, unit_cost::text AS unit_cost FROM inventory.products WHERE org_id = $1 AND sku = ANY($2::text[])",
    [orgId, skus],
  );
  const bySku = new Map(products.map((p) => [p.sku, p]));
  const missing = skus.filter((s) => !bySku.has(s));
  if (missing.length) throw new InventoryInputError(`Unknown product code(s): ${missing.join(", ")}. Use list_products to find the right SKU.`);
  const wrong = products.filter((p) => p.supplier_id !== input.supplier_id).map((p) => p.sku);
  if (wrong.length) {
    throw new InventoryInputError(`${wrong.join(", ")} ${wrong.length === 1 ? "is" : "are"} not supplied by ${supplier[0].name}. Put them on an order to their own supplier (see list_products).`);
  }
  const [po] = await db.query<{ po_id: number }>(
    "INSERT INTO inventory.purchase_orders (org_id, supplier_id, notes, created_by) VALUES ($1, $2, $3, $4) RETURNING po_id",
    [orgId, input.supplier_id, input.notes, userId],
  );
  for (const [i, line] of input.lines.entries()) {
    const p = bySku.get(line.sku)!;
    await db.query(
      "INSERT INTO inventory.purchase_order_lines (org_id, po_id, line_no, product_id, quantity, unit_cost) VALUES ($1, $2, $3, $4, $5, $6)",
      [orgId, po!.po_id, i + 1, p.product_id, line.quantity, p.unit_cost],
    );
  }
  return po!.po_id;
}

/**
 * Moves an order from one status to the next, only if it is still in an
 * allowed status (the WHERE clause makes a repeat or a race change nothing).
 * Returns false when no row changed.
 */
export async function changePoStatus(db: Db, orgId: string, userId: string, poId: number, to: "approved" | "cancelled", from: readonly PoStatus[]): Promise<boolean> {
  const rows = await db.query(
    to === "approved"
      ? `UPDATE inventory.purchase_orders SET status = 'approved', approved_by = $3, approved_at = now()
          WHERE org_id = $1 AND po_id = $2 AND status = ANY($4::text[]) RETURNING po_id`
      : `UPDATE inventory.purchase_orders SET status = 'cancelled', cancelled_by = $3, cancelled_at = now()
          WHERE org_id = $1 AND po_id = $2 AND status = ANY($4::text[]) RETURNING po_id`,
    [orgId, poId, userId, [...from]],
  );
  return rows.length === 1;
}

// --- Stock adjustments --------------------------------------------------------------

export interface ProductStock {
  product_id: number;
  sku: string;
  name: string;
  unit: string;
  on_hand: number;
  /** The newest ledger row for this product (0 if none): what a confirmation is bound to. */
  last_movement: number;
}

/** One product's stock and newest ledger row, by SKU, or null if this company has no such product. */
export async function productStock(db: Db, orgId: string, sku: string): Promise<ProductStock | null> {
  const rows = await db.query<ProductStock>(
    `SELECT p.product_id, p.sku, p.name, p.unit,
            COALESCE((SELECT sum(quantity) FROM inventory.stock_movements m WHERE m.org_id = p.org_id AND m.product_id = p.product_id), 0)::int AS on_hand,
            COALESCE((SELECT max(movement_id) FROM inventory.stock_movements m WHERE m.org_id = p.org_id AND m.product_id = p.product_id), 0)::int AS last_movement
       FROM inventory.products p
      WHERE p.org_id = $1 AND p.sku = $2`,
    [orgId, sku],
  );
  return rows[0] ?? null;
}

/**
 * Records one adjustment, inside the caller's transaction. It first takes a
 * lock on this one product for the rest of the transaction (two adjustments
 * to the same product run one after the other), then re-reads the product:
 * if its ledger moved since the user confirmed (`expectedLastMovement`), it
 * refuses, so a confirmation can never be applied twice or to changed stock.
 */
export async function recordAdjustment(
  db: Db,
  orgId: string,
  userId: string,
  input: { sku: string; quantity: number; reason: string },
  expectedLastMovement: number | null,
): Promise<{ before: ProductStock; on_hand: number }> {
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1 || ':' || $2, 21))", [orgId, input.sku]);
  const before = await productStock(db, orgId, input.sku);
  if (!before) throw new InventoryInputError(`Unknown product code ${input.sku}. Use list_products to find the right SKU.`);
  if (expectedLastMovement !== null && before.last_movement !== expectedLastMovement) {
    throw new InventoryInputError("The stock for this product changed since the user confirmed, so nothing was recorded. Show the user the new stock level and ask again.");
  }
  if (before.on_hand + input.quantity < 0) {
    throw new InventoryInputError(`That would take ${before.sku} below zero: ${before.on_hand} ${before.unit} on hand, adjustment ${input.quantity}. Nothing was recorded. Check the count.`);
  }
  await db.query(
    "INSERT INTO inventory.stock_movements (org_id, product_id, kind, quantity, reason, created_by) VALUES ($1, $2, 'adjustment', $3, $4, $5)",
    [orgId, before.product_id, input.quantity, input.reason, userId],
  );
  return { before, on_hand: before.on_hand + input.quantity };
}

// --- KPIs ---------------------------------------------------------------------------

export interface InventoryKpis {
  stock_value: string;
  products: number;
  low_stock: number;
  out_of_stock: number;
  open_orders: number;
  open_order_value: string;
  awaiting_approval: number;
  units_sold_30d: number;
  units_received_30d: number;
}

/** The headline numbers for the KPI dashboard, all computed in Postgres. */
export async function inventoryKpis(db: Db, orgId: string): Promise<InventoryKpis> {
  const [stock] = await db.query<{ stock_value: string; products: number; low_stock: number; out_of_stock: number }>(
    `SELECT COALESCE(sum(stock_value::numeric), 0)::numeric(14,2)::text AS stock_value,
            count(*)::int AS products,
            count(*) FILTER (WHERE status = 'low')::int AS low_stock,
            count(*) FILTER (WHERE status = 'out')::int AS out_of_stock
       FROM (${STOCK_SQL}) x`,
    [orgId],
  );
  const [orders] = await db.query<{ open_orders: number; open_order_value: string; awaiting_approval: number }>(
    `SELECT count(DISTINCT o.po_id)::int AS open_orders,
            COALESCE(sum(l.quantity * l.unit_cost), 0)::numeric(14,2)::text AS open_order_value,
            count(DISTINCT o.po_id) FILTER (WHERE o.status = 'draft')::int AS awaiting_approval
       FROM inventory.purchase_orders o
       LEFT JOIN inventory.purchase_order_lines l ON l.org_id = o.org_id AND l.po_id = o.po_id
      WHERE o.org_id = $1 AND o.status IN ('draft', 'approved')`,
    [orgId],
  );
  const [moves] = await db.query<{ units_sold_30d: number; units_received_30d: number }>(
    `SELECT COALESCE(-sum(quantity) FILTER (WHERE kind = 'sale'), 0)::int AS units_sold_30d,
            COALESCE(sum(quantity) FILTER (WHERE kind = 'receipt'), 0)::int AS units_received_30d
       FROM inventory.stock_movements
      WHERE org_id = $1 AND created_at >= now() - interval '30 days'`,
    [orgId],
  );
  return { ...stock!, ...orders!, ...moves! };
}

// --- Reorder playbook (extra 1) ---------------------------------------------------------

export interface ReorderPlaybook {
  approval_threshold: string;
  reorder_rules: string[];
  approvers: string[];
  version: number;
  updated_at: string;
}

/** This company's reorder playbook, or null if it has none. */
export async function getReorderPlaybook(db: Db, orgId: string): Promise<ReorderPlaybook | null> {
  const rows = await db.query<ReorderPlaybook>(
    `SELECT approval_threshold::text AS approval_threshold, reorder_rules, approvers, version, ${iso("updated_at")} AS updated_at
       FROM inventory.reorder_playbook WHERE org_id = $1`,
    [orgId],
  );
  const p = rows[0];
  if (!p) return null;
  // Stored as JSON arrays; anything that isn't a short string is dropped, never rendered.
  const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.length <= 400) : []);
  return { ...p, reorder_rules: strings(p.reorder_rules), approvers: strings(p.approvers) };
}
