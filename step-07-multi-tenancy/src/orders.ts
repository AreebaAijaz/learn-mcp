import type { Db } from "./db";
import { answerQuestion, IN_RANGE, LINES, MONEY, QUESTIONS, REVENUE, type Row } from "./sales";

// The list and summary tools: list_orders pages through orders, and
// get_sales_summary totals sales by month, product or customer. As in sales.ts,
// every statement is written here, values go in as $1, $2, ..., and $1 is
// ALWAYS the company from the verified token, never from the model.

// --- list_orders ---------------------------------------------------------------

/** The filters a page of orders may use. All optional; the company is not one of them. */
export interface OrderFilters {
  /** First day to include, YYYY-MM-DD. */
  from?: string | undefined;
  /** Last day to include, YYYY-MM-DD. */
  to?: string | undefined;
  /** Part of a customer's name, any case. */
  customer?: string | undefined;
  /** Part of a product's name, any case: orders with at least one such line. */
  product?: string | undefined;
}

export interface OrderSummaryRow extends Row {
  order_id: string;
  order_date: string;
  customer: string;
  city: string;
  lines: number;
  units: number;
  total: string;
}

export interface OrderPage {
  orders: OrderSummaryRow[];
  /** Pass back as `cursor` for the next page; null on the last page. */
  nextCursor: string | null;
  /** Every order the filters match, across all pages. */
  matching: { orders: number; revenue: string };
}

/** A cursor that can't be read, or that came from a call with other filters. */
export class InvalidCursorError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidCursorError";
  }
}

// $1 company, $2 from, $3 to, $4 customer pattern, $5 product pattern
// (NULL means no filter). The patterns are ILIKE patterns built by
// containsPattern(), so a '%' or '_' the user typed matches only itself.
const ORDER_FILTER = `
       o.org_id = $1 AND ${IN_RANGE}
   AND ($4::text IS NULL OR cu.name ILIKE $4 ESCAPE '\\')
   AND ($5::text IS NULL OR EXISTS (
         SELECT 1
           FROM order_items fi
           JOIN products fp ON fp.org_id = fi.org_id AND fp.product_id = fi.product_id
          WHERE fi.org_id = o.org_id AND fi.order_id = o.order_id
            AND fp.name ILIKE $5 ESCAPE '\\'))`;

const ORDERS_WITH_LINES = `
       orders o
  JOIN customers cu        ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
  LEFT JOIN order_items i  ON i.org_id = o.org_id AND i.order_id = o.order_id`;

// Keyset pagination: newest first, ties broken by order_id, so the order is
// total and stable. A page starts just after the last row of the previous one
// ($6 date, $7 order_id), which stays correct when new orders arrive, unlike
// OFFSET, and costs the same on page 100 as on page 1 (index orders_date_idx).
const PAGE_SQL = `
  SELECT o.order_id,
         to_char(o.order_date, 'YYYY-MM-DD') AS order_date,
         cu.name AS customer,
         cu.city,
         count(i.product_id)::int AS lines,
         coalesce(sum(i.quantity), 0)::int AS units,
         ${MONEY(`coalesce(${REVENUE}, 0)`)} AS total
    FROM ${ORDERS_WITH_LINES}
   WHERE ${ORDER_FILTER}
     AND ($6::date IS NULL OR (o.order_date, o.order_id) < ($6::date, $7::text))
   GROUP BY o.order_id, o.order_date, cu.name, cu.city
   ORDER BY o.order_date DESC, o.order_id DESC
   LIMIT $8`;

// The short summary that comes with every page: how many orders match in all,
// and what they are worth, so the model can answer "how many?" without paging.
const MATCHING_SQL = `
  SELECT count(DISTINCT o.order_id)::int AS orders,
         ${MONEY(`coalesce(${REVENUE}, 0)`)} AS revenue
    FROM ${ORDERS_WITH_LINES}
   WHERE ${ORDER_FILTER}`;

/** "rawal" -> "%rawal%", with \, % and _ escaped so they match themselves. */
function containsPattern(text: string | undefined): string | null {
  if (text === undefined) return null;
  return `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

/** The filters as one string, so a cursor can only continue the listing it came from. */
function filterKey(f: OrderFilters): string {
  return JSON.stringify([f.from ?? null, f.to ?? null, f.customer ?? null, f.product ?? null]);
}

interface CursorBody {
  /** order_date of the last row on the page. */
  d: string;
  /** order_id of the last row on the page. */
  id: string;
  /** filterKey() of the call that made it. */
  f: string;
  /** The company and the user it was made for (book lesson 18.12, rule 4). */
  o: string;
  u: string;
}

// base64url of UTF-8 JSON. Opaque to the model, and NOT a secret: it holds a
// position, the filters, and the company and user it was made for. A cursor
// handed to another company or person is refused (rule 4), so a pasted or
// replayed cursor can never continue someone else's listing. Even without that
// check it could only mean "orders before this date" for the CALLER's company,
// because $1 always comes from the token; the check makes the mistake visible.
function encodeCursor(body: CursorBody): string {
  const bytes = new TextEncoder().encode(JSON.stringify(body));
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

const BAD_CURSOR = "cursor is not one this tool returned. Leave cursor out to start from the newest order, or pass nextCursor from the previous page exactly as it was.";

function decodeCursor(cursor: string, filters: OrderFilters, owner: { orgId: string; userId: string }): CursorBody {
  let body: unknown;
  try {
    const binary = atob(cursor.replaceAll("-", "+").replaceAll("_", "/"));
    body = JSON.parse(new TextDecoder().decode(Uint8Array.from(binary, (c) => c.charCodeAt(0))));
  } catch {
    throw new InvalidCursorError(BAD_CURSOR);
  }
  const b = body as Partial<CursorBody> | null;
  if (
    !b ||
    typeof b.d !== "string" ||
    !/^\d{4}-\d{2}-\d{2}$/.test(b.d) ||
    typeof b.id !== "string" ||
    !/^SO-[0-9]{1,18}$/.test(b.id) ||
    typeof b.f !== "string" ||
    typeof b.o !== "string" ||
    typeof b.u !== "string"
  ) {
    throw new InvalidCursorError(BAD_CURSOR);
  }
  if (b.o !== owner.orgId || b.u !== owner.userId) {
    throw new InvalidCursorError(
      "cursor was made for another person or company, so it can't continue this listing. Leave cursor out to start again from the newest order.",
    );
  }
  if (b.f !== filterKey(filters)) {
    throw new InvalidCursorError(
      "cursor came from a call with different filters (from, to, customer or product). Repeat that call's filters with this cursor, or leave cursor out to start again with the new filters.",
    );
  }
  return { d: b.d, id: b.id, f: b.f, o: b.o, u: b.u };
}

/**
 * One page of the caller's company's orders, newest first. `orgId` and
 * `page.userId` come from the verified tenant context (server.ts), never from
 * the model; the cursor is bound to both.
 */
export async function listOrders(
  db: Db,
  orgId: string,
  filters: OrderFilters,
  page: { limit: number; cursor?: string | undefined; userId: string },
): Promise<OrderPage> {
  const owner = { orgId, userId: page.userId };
  const after = page.cursor === undefined ? null : decodeCursor(page.cursor, filters, owner);
  const base = [orgId, filters.from ?? null, filters.to ?? null, containsPattern(filters.customer), containsPattern(filters.product)];

  // One extra row tells us whether there is another page, without a count.
  const rows = await db.query<OrderSummaryRow>(PAGE_SQL, [...base, after?.d ?? null, after?.id ?? null, page.limit + 1]);
  const orders = rows.slice(0, page.limit);
  const last = orders.at(-1);
  const nextCursor =
    rows.length > page.limit && last ? encodeCursor({ d: last.order_date, id: last.order_id, f: filterKey(filters), o: orgId, u: page.userId }) : null;

  const [matching] = await db.query<{ orders: number; revenue: string }>(MATCHING_SQL, base);
  return { orders, nextCursor, matching: matching ?? { orders: 0, revenue: "0.00" } };
}

// --- get_sales_summary ---------------------------------------------------------

/** Each grouping reuses the answer_business_question query that already totals it. */
export const SUMMARY_GROUPS = {
  month: "monthly_revenue",
  product: "top_products",
  customer: "top_customers",
} as const satisfies Record<string, keyof typeof QUESTIONS>;

export type SummaryGroup = keyof typeof SUMMARY_GROUPS;
export const SUMMARY_GROUP_NAMES = Object.keys(SUMMARY_GROUPS) as [SummaryGroup, ...SummaryGroup[]];

export interface SalesTotals {
  orders: number;
  months: number;
  products: number;
  customers: number;
  revenue: string;
}

export interface SalesSummary {
  rows: Row[];
  totals: SalesTotals;
  /** How many months, products or customers had sales in the range. */
  groups: number;
  /** Revenue of the products or customers past the limit; null when every group is shown. */
  otherRevenue: string | null;
}

// The grand totals for the range, so a summary always says what the whole is,
// even when it shows only the top few products or customers.
const TOTALS_SQL = `
  SELECT count(DISTINCT o.order_id)::int AS orders,
         count(DISTINCT date_trunc('month', o.order_date))::int AS months,
         count(DISTINCT i.product_id)::int AS products,
         count(DISTINCT o.customer_id)::int AS customers,
         ${MONEY(`coalesce(${REVENUE}, 0)`)} AS revenue
    FROM ${LINES}
   WHERE o.org_id = $1 AND ${IN_RANGE}`;

/** "1234.50" -> 123450n. Money is text with two decimals (see sales.ts), so no float ever rounds it. */
function toCents(money: string): bigint {
  const match = /^(-?)(\d+)\.(\d{2})$/.exec(money);
  if (!match) throw new Error(`Unexpected money value: ${money}`);
  const cents = BigInt(match[2]!) * 100n + BigInt(match[3]!);
  return match[1] ? -cents : cents;
}

function fromCents(cents: bigint): string {
  const sign = cents < 0n ? "-" : "";
  const abs = cents < 0n ? -cents : cents;
  return `${sign}${abs / 100n}.${String(abs % 100n).padStart(2, "0")}`;
}

/** Sales for the caller's company, grouped by month, product or customer. */
export async function summarizeSales(
  db: Db,
  orgId: string,
  groupBy: SummaryGroup,
  options: { from?: string | undefined; to?: string | undefined; limit: number },
): Promise<SalesSummary> {
  const rows = await answerQuestion(db, orgId, SUMMARY_GROUPS[groupBy], options);
  const [totalsRow] = await db.query<SalesTotals>(TOTALS_SQL, [orgId, options.from ?? null, options.to ?? null]);
  const totals = totalsRow ?? { orders: 0, months: 0, products: 0, customers: 0, revenue: "0.00" };

  const groups = { month: totals.months, product: totals.products, customer: totals.customers }[groupBy];
  let otherRevenue: string | null = null;
  if (rows.length < groups) {
    const shown = rows.reduce((sum, r) => sum + toCents(String(r.revenue)), 0n);
    otherRevenue = fromCents(toCents(totals.revenue) - shown);
  }
  return { rows, totals, groups, otherRevenue };
}
