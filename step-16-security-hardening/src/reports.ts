import { z } from "zod";
import type { Db } from "./db";
import { TenantEnvelopeSchema } from "./tenant";

// Year-end sales reports (step 13): the SQL and the small shapes shared by the
// GenerateSalesReport Workflow (src/report-workflow.ts), the step 13 tools
// (src/server.ts) and, from step 14, the Tasks extension (src/report-tasks.ts).
//
// Step 14: a report covers `months` months ENDING on 31 December of `year`
// (12, the default, is the calendar year exactly as in step 13; at most
// MAX_MONTHS). Months are keyed "YYYY-MM" because a range over 12 months
// holds the same month of two years. Every function takes a Db from forTenant(), so every query
// runs in ONE transaction with the company set for row-level security, and
// every query ALSO filters on org_id = $1 (test/query-org-filter.test.ts
// explains why both).

/** Orders read per Workflow step. 367 demo orders take 2 pages. */
export const PAGE_SIZE = 200;
/**
 * At most this many page steps per run (80,000 orders). A Workflow instance
 * has a step limit (1,024 on the free plan), and every page is one step.
 */
export const MAX_PAGES = 400;
/** How long a finished report waits for an admin before the run ends "expired". */
export const APPROVAL_TIMEOUT = "7 days";
/** The event type approve_report sends and the Workflow waits for. */
export const APPROVAL_EVENT = "approval";

/** Step 14: the longest report anyone may ask for. */
export const MAX_MONTHS = 24;
/** Step 14: reports covering more months than this ask the user to confirm first. */
export const CONFIRM_ABOVE_MONTHS = 12;
/** Step 14: the event type tasks/update sends with the user's answer. */
export const CONFIRMATION_EVENT = "confirmation";
/** Step 14: how long a task waits in input_required before it is cancelled. */
export const CONFIRMATION_TIMEOUT = "1 day";
/** Step 14: the inputRequests key of the size confirmation. Used once per task. */
export const CONFIRM_KEY = "confirm_size";

export const REPORT_STATUSES = [
  "queued",
  "awaiting_confirmation",
  "reading",
  "computing",
  "saved",
  "awaiting_approval",
  "publishing",
  "published",
  "refused",
  "expired",
  "failed",
  "cancelled",
] as const;
export type ReportStatus = (typeof REPORT_STATUSES)[number];
/** A run in one of these has ended: nothing more will happen to it. */
export const FINAL_STATUSES: readonly ReportStatus[] = ["published", "refused", "expired", "failed", "cancelled"];
/** The same list as SQL, for the "an ended run is never changed" guards. */
const ENDED_SQL = "('published', 'refused', 'expired', 'failed', 'cancelled')";

// --- Run codes ---------------------------------------------------------------------

/** No I, O, 0 or 1, so a code read aloud or retyped can't be misread. */
const RUN_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
/** A run code: 10 capital letters and digits, like K7M2Q9XR4T (50 random bits). */
export const RUN_ID = /^[A-Z0-9]{10}$/;

export function newRunId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(10));
  return [...bytes].map((b) => RUN_ALPHABET[b % RUN_ALPHABET.length]).join("");
}

// --- The Workflow's params: the tenant envelope and the year, nothing else -----------

export const ReportParamsSchema = TenantEnvelopeSchema.extend({
  year: z.number().int().min(2000).max(2100),
  // Step 14 (optional, so step 13's params still parse): the months covered,
  // and whether a long report must wait for the user's confirmation (a task)
  // or was already confirmed before it started (the fallback path).
  months: z.number().int().min(1).max(MAX_MONTHS).optional(),
  askToConfirm: z.boolean().optional(),
}).strict();
export type ReportParams = z.infer<typeof ReportParamsSchema>;

/** What tasks/update sends with the confirmation event (step 14). */
export const ConfirmationPayloadSchema = z.object({ userId: z.string().min(1).max(128), requestId: z.uuid(), answer: z.enum(["yes", "no"]) }).strict();
export type ConfirmationPayload = z.infer<typeof ConfirmationPayloadSchema>;

/** What approve_report sends with the approval event. */
export const ApprovalPayloadSchema = z.object({ approverId: z.string().min(1).max(128), requestId: z.uuid() }).strict();
export type ApprovalPayload = z.infer<typeof ApprovalPayloadSchema>;

// --- The short summary (what get_report_status shows) ----------------------------------

export const ReportSummarySchema = z.object({
  year: z.number(),
  months: z.number().optional().describe("Months covered, ending 31 December of year (step 14). Missing means 12."),
  from: z.string().optional().describe("First day covered, YYYY-MM-DD (step 14)."),
  orders: z.number(),
  revenue: z.string().describe("Total revenue in PKR, as text so it is exact."),
  products: z.number().describe("How many different products sold."),
  customers: z.number().describe("How many different customers bought."),
  best_month: z.object({ month: z.string(), revenue: z.string() }).nullable(),
  top_product: z.object({ name: z.string(), revenue: z.string() }).nullable(),
  top_customer: z.object({ name: z.string(), revenue: z.string() }).nullable(),
  computed_at: z.string(),
});
export type ReportSummary = z.infer<typeof ReportSummarySchema>;

// --- The run's record --------------------------------------------------------------

export interface ReportRun {
  run_id: string;
  requested_by: string;
  year: number;
  status: ReportStatus;
  current_step: string | null;
  summary: ReportSummary | null;
  approved_by: string | null;
  created_at: string;
  updated_at: string;
  published_at: string | null;
  publish_refused_reason: string | null;
  failure_reason: string | null;
  // Step 14
  months: number;
  via_task: boolean;
  orders_counted: number | null;
  pages_total: number | null;
  pages_done: number;
  confirm_key: string | null;
  confirm_message: string | null;
  confirmed_by: string | null;
  confirm_answer: "yes" | "no" | null;
  cancelled_by: string | null;
  cancelled_reason: string | null;
}

const RUN_COLUMNS = `run_id, requested_by, year, status, current_step, summary, approved_by,
  to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at,
  to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS updated_at,
  to_char(published_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS published_at,
  publish_refused_reason, failure_reason,
  months, via_task, orders_counted, pages_total, pages_done, confirm_key, confirm_message,
  confirmed_by, confirm_answer, cancelled_by, cancelled_reason`;

/** The tool's first write: the run's record, before the Workflow instance exists. */
export async function insertRun(
  db: Db,
  orgId: string,
  runId: string,
  userId: string,
  year: number,
  months = 12,
  viaTask = false,
): Promise<void> {
  await db.query(
    `INSERT INTO reports (org_id, run_id, requested_by, year, status, current_step, months, via_task)
     VALUES ($1, $2, $3, $4, 'queued', 'waiting to start', $5, $6)`,
    [orgId, runId, userId, year, months, viaTask],
  );
}

/** The first day a report covers: the first of the month, `months` months before 1 January of year + 1. */
export function periodStart(year: number, months: number): string {
  const d = new Date(Date.UTC(year + 1, 0, 1));
  d.setUTCMonth(d.getUTCMonth() - months);
  return d.toISOString().slice(0, 10);
}

/** "July 2025 to December 2026": the range in words, for messages. */
export function periodWords(year: number, months: number): string {
  const [y, m] = periodStart(year, months).split("-").map(Number) as [number, number];
  return `${MONTHS[m - 1]} ${y} to December ${year}`;
}

/** One run of this company, or null. Row-level security AND the org_id filter keep it to this company. */
export async function getRun(db: Db, orgId: string, runId: string): Promise<ReportRun | null> {
  const rows = await db.query<ReportRun>(`SELECT ${RUN_COLUMNS} FROM reports WHERE org_id = $1 AND run_id = $2`, [orgId, runId]);
  return rows[0] ?? null;
}

/** Moves a run that hasn't ended to a new status and step label. Ended runs are never changed. */
export async function setRunStatus(db: Db, orgId: string, runId: string, status: ReportStatus, step: string): Promise<void> {
  await db.query(
    `UPDATE reports SET status = $3, current_step = $4, updated_at = now()
      WHERE org_id = $1 AND run_id = $2 AND status NOT IN ${ENDED_SQL}`,
    [orgId, runId, status, step],
  );
}

/** Ends a run as refused, with the reason the user will see. */
export async function refuseRun(db: Db, orgId: string, runId: string, reason: string): Promise<void> {
  await db.query(
    `UPDATE reports SET status = 'refused', publish_refused_reason = $3, current_step = 'stopped', updated_at = now()
      WHERE org_id = $1 AND run_id = $2 AND status NOT IN ${ENDED_SQL}`,
    [orgId, runId, reason],
  );
}

// --- Step 1: read the year's orders in pages --------------------------------------------

/** How many orders the company has in the `months` months ending with `year`, and so how many pages. */
export async function countYearOrders(db: Db, orgId: string, year: number, months = 12): Promise<number> {
  const [row] = await db.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM orders
      WHERE org_id = $1 AND order_date >= $3::date AND order_date < make_date($2 + 1, 1, 1)`,
    [orgId, year, periodStart(year, months)],
  );
  return row!.n;
}

/** Records the count and the page total (step 14 progress). Idempotent. */
export async function recordCount(db: Db, orgId: string, runId: string, orders: number, pages: number): Promise<void> {
  await db.query(
    `UPDATE reports SET orders_counted = $3, pages_total = $4, updated_at = now()
      WHERE org_id = $1 AND run_id = $2 AND status NOT IN ${ENDED_SQL}`,
    [orgId, runId, orders, pages],
  );
}

/**
 * Step 14: puts the run into awaiting_confirmation with the question to ask
 * (shown by tasks/get as input_required). Idempotent: the same key and
 * message each time, and only while the run hasn't been answered or ended.
 */
export async function askConfirmation(db: Db, orgId: string, runId: string, message: string): Promise<void> {
  await db.query(
    `UPDATE reports SET status = 'awaiting_confirmation', confirm_key = $3, confirm_message = $4,
            current_step = 'waiting for you to confirm the report size', updated_at = now()
      WHERE org_id = $1 AND run_id = $2 AND confirm_answer IS NULL AND status NOT IN ${ENDED_SQL}`,
    [orgId, runId, CONFIRM_KEY, message],
  );
}

/**
 * Step 14 (tasks/update): records the answer, once, and only from the person
 * who started the run, only while it is waiting. Returns false otherwise, so
 * the caller sends no event.
 */
export async function recordConfirmation(db: Db, orgId: string, runId: string, userId: string, answer: "yes" | "no"): Promise<boolean> {
  const rows = await db.query(
    `UPDATE reports SET confirmed_by = $3, confirm_answer = $4, current_step = 'answer received', updated_at = now()
      WHERE org_id = $1 AND run_id = $2 AND requested_by = $3 AND status = 'awaiting_confirmation' AND confirm_answer IS NULL
      RETURNING run_id`,
    [orgId, runId, userId, answer],
  );
  return rows.length === 1;
}

/** Undoes recordConfirmation when the event could not be delivered, so the user can answer again. */
export async function undoConfirmation(db: Db, orgId: string, runId: string, userId: string): Promise<void> {
  await db.query(
    `UPDATE reports SET confirmed_by = NULL, confirm_answer = NULL, current_step = 'waiting for you to confirm the report size', updated_at = now()
      WHERE org_id = $1 AND run_id = $2 AND status = 'awaiting_confirmation' AND confirmed_by = $3`,
    [orgId, runId, userId],
  );
}

/**
 * Step 14: ends a run as cancelled, with the reason the user will see. An
 * ended run is never changed, so a run that already finished stays finished.
 * Returns true if this call cancelled it.
 */
export async function cancelRun(db: Db, orgId: string, runId: string, by: string, reason: string): Promise<boolean> {
  const rows = await db.query(
    `UPDATE reports SET status = 'cancelled', cancelled_by = $3, cancelled_reason = $4, current_step = 'stopped', updated_at = now()
      WHERE org_id = $1 AND run_id = $2 AND status NOT IN ${ENDED_SQL}
      RETURNING run_id`,
    [orgId, runId, by, reason.slice(0, 500)],
  );
  return rows.length === 1;
}

/** Step 14: the full saved report (the task's result): the three totals tables. */
export interface ReportTables {
  totals_by_month: Array<{ month: string; orders: number; revenue: string }>;
  totals_by_product: Array<{ product: string; orders: number; revenue: string }>;
  totals_by_customer: Array<{ customer: string; orders: number; revenue: string }>;
}

export async function getReportTables(db: Db, orgId: string, runId: string): Promise<ReportTables | null> {
  const rows = await db.query<{ m: ReportTables["totals_by_month"] | null; p: ReportTables["totals_by_product"] | null; c: ReportTables["totals_by_customer"] | null }>(
    `SELECT totals_by_month AS m, totals_by_product AS p, totals_by_customer AS c FROM reports WHERE org_id = $1 AND run_id = $2`,
    [orgId, runId],
  );
  const r = rows[0];
  if (!r || !r.m) return null;
  return { totals_by_month: r.m, totals_by_product: r.p ?? [], totals_by_customer: r.c ?? [] };
}

/** Where a page ends: the last order's date and number. The next page starts after it. */
export interface PageCursor {
  date: string;
  orderId: string;
}

/**
 * Reads ONE page of the year's orders (keyset paging on date, then order
 * number), adds up that page's lines by month, product and customer IN SQL,
 * and stores the result in the run's page_totals under the page number. It
 * returns only the count and where the page ended: raw rows never leave the
 * database, and the Workflow's saved step result stays tiny.
 *
 * Idempotent: a retry reads the same page (same cursor) and overwrites the
 * same page_totals entry with the same numbers.
 */
export async function readOrdersPage(
  db: Db,
  orgId: string,
  runId: string,
  year: number,
  page: number,
  after: PageCursor | null,
  nextStep: string,
  months = 12,
): Promise<{ count: number; last: PageCursor | null }> {
  const [row] = await db.query<{ count: number; last_date: string | null; last_id: string | null; totals: unknown }>(
    `WITH page AS (
       SELECT o.order_id, o.order_date, o.customer_id
         FROM orders o
        WHERE o.org_id = $1
          AND o.order_date >= $6::date AND o.order_date < make_date($2 + 1, 1, 1)
          AND ($3::date IS NULL OR (o.order_date, o.order_id) > ($3::date, $4::text))
        ORDER BY o.order_date, o.order_id
        LIMIT $5
     ), lines AS (
       SELECT p.order_id, to_char(p.order_date, 'YYYY-MM') AS month, c.name AS customer, pr.name AS product,
              i.quantity * i.unit_price AS amount
         FROM page p
         JOIN order_items i ON i.org_id = $1 AND i.order_id = p.order_id
         JOIN customers c   ON c.org_id = $1 AND c.customer_id = p.customer_id
         JOIN products pr   ON pr.org_id = $1 AND pr.product_id = i.product_id
     ), last AS (
       SELECT order_date::text AS d, order_id FROM page ORDER BY order_date DESC, order_id DESC LIMIT 1
     )
     SELECT (SELECT count(*)::int FROM page) AS count,
            (SELECT d FROM last) AS last_date,
            (SELECT order_id FROM last) AS last_id,
            jsonb_build_object(
              'by_month',    (SELECT coalesce(jsonb_object_agg(k, jsonb_build_object('orders', n, 'revenue', r)), '{}')
                                FROM (SELECT month AS k, count(DISTINCT order_id) AS n, sum(amount)::text AS r FROM lines GROUP BY month) x),
              'by_product',  (SELECT coalesce(jsonb_object_agg(k, jsonb_build_object('orders', n, 'revenue', r)), '{}')
                                FROM (SELECT product AS k, count(DISTINCT order_id) AS n, sum(amount)::text AS r FROM lines GROUP BY product) x),
              'by_customer', (SELECT coalesce(jsonb_object_agg(k, jsonb_build_object('orders', n, 'revenue', r)), '{}')
                                FROM (SELECT customer AS k, count(DISTINCT order_id) AS n, sum(amount)::text AS r FROM lines GROUP BY customer) x)
            ) AS totals`,
    [orgId, year, after?.date ?? null, after?.orderId ?? null, PAGE_SIZE, periodStart(year, months)],
  );
  await db.query(
    `UPDATE reports
        SET page_totals = jsonb_set(page_totals, ARRAY[$3::text], $4::jsonb, true),
            status = 'reading', current_step = $5, pages_done = GREATEST(pages_done, $6), updated_at = now()
      WHERE org_id = $1 AND run_id = $2 AND status NOT IN ${ENDED_SQL}`,
    [orgId, runId, String(page), JSON.stringify(row!.totals), nextStep, page],
  );
  return { count: row!.count, last: row!.last_date && row!.last_id ? { date: row!.last_date, orderId: row!.last_id } : null };
}

// --- Step 2: compute the totals -----------------------------------------------------

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/**
 * Adds the pages' partial totals together IN SQL (numeric, so money stays
 * exact) and writes the finished totals by month (all 12), product and
 * customer (largest revenue first) onto the run. Returns the short summary.
 *
 * Idempotent: it only READS page_totals and OVERWRITES the three totals
 * columns, so running it twice gives the same totals.
 */
export async function computeTotals(db: Db, orgId: string, runId: string, year: number, nextStep: string, months = 12): Promise<ReportSummary> {
  const [row] = await db.query<{
    orders: number;
    revenue: string;
    products: number;
    customers: number;
    best_month: string | null;
    best_month_revenue: string | null;
    top_product: string | null;
    top_product_revenue: string | null;
    top_customer: string | null;
    top_customer_revenue: string | null;
  }>(
    `WITH pages AS (
       SELECT p.value AS t FROM reports r, jsonb_each(r.page_totals) AS p WHERE r.org_id = $1 AND r.run_id = $2
     ), m AS (
       SELECT e.key AS k, sum((e.value->>'orders')::int) AS orders, sum((e.value->>'revenue')::numeric) AS revenue
         FROM pages, jsonb_each(t->'by_month') AS e GROUP BY e.key
     ), pr AS (
       SELECT e.key AS k, sum((e.value->>'orders')::int) AS orders, sum((e.value->>'revenue')::numeric) AS revenue
         FROM pages, jsonb_each(t->'by_product') AS e GROUP BY e.key
     ), cu AS (
       SELECT e.key AS k, sum((e.value->>'orders')::int) AS orders, sum((e.value->>'revenue')::numeric) AS revenue
         FROM pages, jsonb_each(t->'by_customer') AS e GROUP BY e.key
     ), months AS (
       -- Every month of the range, "YYYY-MM", even the ones with no orders.
       SELECT to_char(g, 'YYYY-MM') AS k, coalesce(m.orders, 0) AS orders, coalesce(m.revenue, 0)::numeric(14,2) AS revenue
         FROM generate_series($4::date::timestamp, make_date($5::int + 1, 1, 1) - interval '1 month', interval '1 month') AS g
         LEFT JOIN m ON m.k = to_char(g, 'YYYY-MM')
     ), saved AS (
       UPDATE reports SET
         totals_by_month    = (SELECT jsonb_agg(jsonb_build_object('month', k, 'orders', orders, 'revenue', revenue::text) ORDER BY k) FROM months),
         totals_by_product  = (SELECT coalesce(jsonb_agg(jsonb_build_object('product', k, 'orders', orders, 'revenue', revenue::numeric(14,2)::text) ORDER BY revenue DESC, k), '[]') FROM pr),
         totals_by_customer = (SELECT coalesce(jsonb_agg(jsonb_build_object('customer', k, 'orders', orders, 'revenue', revenue::numeric(14,2)::text) ORDER BY revenue DESC, k), '[]') FROM cu),
         status = 'computing', current_step = $3, updated_at = now()
        WHERE org_id = $1 AND run_id = $2 AND status NOT IN ${ENDED_SQL}
     )
     -- Each leader's name AND amount come from ONE row, sorted on the NUMERIC
     -- column through its table alias (x.revenue). Sorting a subquery like
     -- "SELECT revenue::text ... ORDER BY revenue" sorts the TEXT output column
     -- (Postgres matches output names first), so "846940.00" beat "2695000.00"
     -- and a leader was shown with the wrong amount.
     SELECT (SELECT coalesce(sum(orders), 0)::int FROM months) AS orders,
            (SELECT coalesce(sum(revenue), 0)::numeric(14,2)::text FROM months) AS revenue,
            (SELECT count(*)::int FROM pr) AS products,
            (SELECT count(*)::int FROM cu) AS customers,
            bm.k AS best_month, bm.amount AS best_month_revenue,
            tp.k AS top_product, tp.amount AS top_product_revenue,
            tc.k AS top_customer, tc.amount AS top_customer_revenue
       FROM (SELECT 1) AS one
       LEFT JOIN LATERAL (SELECT x.k, x.revenue::numeric(14,2)::text AS amount FROM months x WHERE x.revenue > 0 ORDER BY x.revenue DESC, x.k LIMIT 1) bm ON true
       LEFT JOIN LATERAL (SELECT x.k, x.revenue::numeric(14,2)::text AS amount FROM pr x ORDER BY x.revenue DESC, x.k LIMIT 1) tp ON true
       LEFT JOIN LATERAL (SELECT x.k, x.revenue::numeric(14,2)::text AS amount FROM cu x ORDER BY x.revenue DESC, x.k LIMIT 1) tc ON true`,
    [orgId, runId, nextStep, periodStart(year, months), year],
  );
  const r = row!;
  const [bestYear, bestMonth] = (r.best_month ?? "").split("-").map(Number) as [number, number];
  return {
    year,
    months,
    from: periodStart(year, months),
    orders: r.orders,
    revenue: r.revenue,
    products: r.products,
    customers: r.customers,
    best_month: r.best_month ? { month: `${MONTHS[bestMonth - 1]!} ${bestYear}`, revenue: r.best_month_revenue! } : null,
    top_product: r.top_product ? { name: r.top_product, revenue: r.top_product_revenue! } : null,
    top_customer: r.top_customer ? { name: r.top_customer, revenue: r.top_customer_revenue! } : null,
    computed_at: new Date().toISOString(),
  };
}

// --- Step 3: save the report ----------------------------------------------------------

/**
 * Saves the finished report with an UPSERT keyed by (company, run id): the
 * row is created if it is somehow missing, or updated if it is there. A retry
 * writes the same values to the same row, so there is never a second report.
 * The per-page partials are no longer needed and are cleared.
 */
export async function saveReport(db: Db, orgId: string, runId: string, userId: string, summary: ReportSummary, nextStep: string): Promise<void> {
  await db.query(
    `INSERT INTO reports (org_id, run_id, requested_by, year, status, current_step, summary)
     VALUES ($1, $2, $3, $4, 'saved', $5, $6::jsonb)
     ON CONFLICT (org_id, run_id) DO UPDATE
        SET status = 'saved', current_step = EXCLUDED.current_step, summary = EXCLUDED.summary,
            page_totals = '{}'::jsonb, updated_at = now()
      WHERE reports.status NOT IN ${ENDED_SQL}`,
    [orgId, runId, userId, summary.year, nextStep, JSON.stringify(summary)],
  );
}

// --- approve_report and step 6: approve and publish ------------------------------------------

/**
 * Records who approved, once, and only while the run is waiting for approval.
 * Returns false if the run isn't waiting (already approved, not ready yet, or
 * ended), so the tool can say so instead of sending a second event.
 */
export async function recordApproval(db: Db, orgId: string, runId: string, approverId: string): Promise<boolean> {
  const rows = await db.query(
    `UPDATE reports SET approved_by = $3, approved_at = now(), status = 'publishing', current_step = 'publishing', updated_at = now()
      WHERE org_id = $1 AND run_id = $2 AND status = 'awaiting_approval' AND approved_by IS NULL
      RETURNING run_id`,
    [orgId, runId, approverId],
  );
  return rows.length === 1;
}

/** Publishes the report. Idempotent: a published report stays as it is, with its first publish time. */
export async function publishReport(db: Db, orgId: string, runId: string): Promise<void> {
  await db.query(
    `UPDATE reports SET status = 'published', published_at = now(), current_step = 'done', updated_at = now()
      WHERE org_id = $1 AND run_id = $2 AND status IN ('awaiting_approval', 'publishing')`,
    [orgId, runId],
  );
}

/**
 * A failed step's reason in plain words. Only our own NonRetryableError
 * messages are shown as they are (they are written for the user); anything
 * else could carry driver or SQL detail, so it gets a generic sentence.
 */
export function plainFailure(err: unknown): string {
  const name = err instanceof Error ? err.name : "";
  const message = err instanceof Error ? err.message : "";
  if (/database could not be reached/i.test(message)) return "The sales database could not be reached, even after several retries.";
  const ours = /^(?:Error: )?NonRetryableError: (.+)$/s.exec(message)?.[1] ?? (name === "NonRetryableError" ? message : null);
  if (ours && ours.length <= 300) return ours;
  return `A step kept failing after all its retries (${name || "unknown error"}).`;
}

/** Marks a run failed after a step ran out of retries. current_step is kept: it names the step that failed. */
export async function failRun(db: Db, orgId: string, runId: string, userId: string, reason: string): Promise<void> {
  // Only the run's own record: a forged envelope (another user) changes nothing.
  await db.query(
    `UPDATE reports SET status = 'failed', failure_reason = $4, updated_at = now()
      WHERE org_id = $1 AND run_id = $2 AND requested_by = $3 AND status NOT IN ${ENDED_SQL}`,
    [orgId, runId, userId, reason.slice(0, 500)],
  );
}

/** Undoes recordApproval when the event could not be sent, so an admin can approve again. */
export async function undoApproval(db: Db, orgId: string, runId: string, approverId: string): Promise<void> {
  await db.query(
    `UPDATE reports SET approved_by = NULL, approved_at = NULL, status = 'awaiting_approval',
            current_step = 'waiting for an admin to approve', updated_at = now()
      WHERE org_id = $1 AND run_id = $2 AND status = 'publishing' AND approved_by = $3`,
    [orgId, runId, approverId],
  );
}
