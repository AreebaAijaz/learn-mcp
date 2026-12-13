import type { Db } from "./db";
import { answerQuestion, IN_RANGE, LINES, MONEY, REVENUE, type Row } from "./sales";

// Step 19: the queries behind the dashboard's three new READ-ONLY tools,
// get_kpi_summary, get_sales_forecast and get_city_performance. As in
// sales.ts and orders.ts, every statement is written here, values go in as
// $1, $2, ..., and $1 is ALWAYS the company from the verified token. They run
// only inside forTenant(), so row-level security limits them to that company
// a second time.

// --- get_kpi_summary -----------------------------------------------------------

export interface Period {
  from: string;
  to: string;
  label: string;
}

export interface Kpi {
  key: "revenue" | "orders" | "average_order" | "customers" | "units";
  label: string;
  value: string;
  previous: string | null;
  change_pct: number | null;
  money: boolean;
}

export interface KpiSummary {
  period: Period;
  compare: Period | null;
  kpis: Kpi[];
}

interface KpiRow {
  revenue: string;
  orders: number;
  average_order: string;
  customers: number;
  units: number;
}

// One period's headline numbers. The average order value is computed by
// Postgres in numeric, so no float rounds it.
const KPI_SQL = `
  SELECT ${MONEY(`coalesce(${REVENUE}, 0)`)} AS revenue,
         count(DISTINCT o.order_id)::int AS orders,
         ${MONEY(`coalesce(${REVENUE} / NULLIF(count(DISTINCT o.order_id), 0), 0)`)} AS average_order,
         count(DISTINCT o.customer_id)::int AS customers,
         coalesce(sum(i.quantity), 0)::int AS units
    FROM ${LINES}
   WHERE o.org_id = $1 AND ${IN_RANGE}`;

// The latest month that has a sale, for "how did we do?" with no dates.
const LATEST_MONTH_SQL = `
  SELECT to_char(date_trunc('month', max(order_date)), 'YYYY-MM-DD') AS first_day
    FROM orders WHERE org_id = $1`;

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

const iso = (d: Date) => d.toISOString().slice(0, 10);
const utc = (s: string) => new Date(`${s}T00:00:00Z`);

/** The last day of the month that `first` (YYYY-MM-01) starts. */
export function monthEnd(first: string): string {
  const d = utc(first);
  return iso(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)));
}

/** "March 2026", "Q1 2026", "January to June 2026" or "2026-03-04 to 2026-03-10". */
export function periodLabel(from: string, to: string): string {
  const f = utc(from);
  const t = utc(to);
  const wholeMonths = f.getUTCDate() === 1 && monthEnd(iso(new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), 1)))) === to;
  if (!wholeMonths) return `${from} to ${to}`;
  const months = (t.getUTCFullYear() - f.getUTCFullYear()) * 12 + t.getUTCMonth() - f.getUTCMonth() + 1;
  const year = f.getUTCFullYear();
  if (months === 1) return `${MONTHS[f.getUTCMonth()]} ${year}`;
  if (months === 3 && f.getUTCMonth() % 3 === 0) return `Q${f.getUTCMonth() / 3 + 1} ${year}`;
  return t.getUTCFullYear() === year ? `${MONTHS[f.getUTCMonth()]} to ${MONTHS[t.getUTCMonth()]} ${year}` : `${from} to ${to}`;
}

/**
 * The period just before [from, to] and of the same length: the same number
 * of whole months when the range is whole months (so March is compared with
 * February, not with 31 days back), otherwise the same number of days.
 */
export function previousPeriod(from: string, to: string): { from: string; to: string } {
  const f = utc(from);
  const t = utc(to);
  const tFirst = iso(new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), 1)));
  if (f.getUTCDate() === 1 && monthEnd(tFirst) === to) {
    const months = (t.getUTCFullYear() - f.getUTCFullYear()) * 12 + t.getUTCMonth() - f.getUTCMonth() + 1;
    const start = new Date(Date.UTC(f.getUTCFullYear(), f.getUTCMonth() - months, 1));
    return { from: iso(start), to: iso(new Date(Date.UTC(f.getUTCFullYear(), f.getUTCMonth(), 0))) };
  }
  const days = Math.round((t.getTime() - f.getTime()) / 86_400_000) + 1;
  return { from: iso(new Date(f.getTime() - days * 86_400_000)), to: iso(new Date(f.getTime() - 86_400_000)) };
}

/** Percent change, one decimal; null when there is nothing to compare with. */
function change(now: string | number, before: string | number): number | null {
  const a = Number(now);
  const b = Number(before);
  if (!Number.isFinite(a) || !Number.isFinite(b) || b === 0) return null;
  return Math.round(((a - b) / b) * 1000) / 10;
}

/**
 * Headline numbers for the caller's company. With no `from`/`to`, the latest
 * month that has a sale. With no `compare`, the period just before.
 * Returns null when the company has no sales at all.
 */
export async function kpiSummary(
  db: Db,
  orgId: string,
  options: { from?: string | undefined; to?: string | undefined; compare?: { from: string; to: string } | "none" | undefined },
): Promise<KpiSummary | null> {
  let from = options.from;
  let to = options.to;
  if (!from && !to) {
    const [latest] = await db.query<{ first_day: string | null }>(LATEST_MONTH_SQL, [orgId]);
    if (!latest?.first_day) return null;
    from = latest.first_day;
    to = monthEnd(latest.first_day);
  } else if (!from) {
    from = iso(new Date(Date.UTC(utc(to!).getUTCFullYear(), utc(to!).getUTCMonth(), 1)));
  } else if (!to) {
    to = monthEnd(iso(new Date(Date.UTC(utc(from).getUTCFullYear(), utc(from).getUTCMonth(), 1))));
  }
  const period: Period = { from: from!, to: to!, label: periodLabel(from!, to!) };
  const [now] = await db.query<KpiRow>(KPI_SQL, [orgId, period.from, period.to]);

  let compare: Period | null = null;
  let before: KpiRow | undefined;
  if (options.compare !== "none") {
    const range = options.compare ?? previousPeriod(period.from, period.to);
    compare = { ...range, label: periodLabel(range.from, range.to) };
    [before] = await db.query<KpiRow>(KPI_SQL, [orgId, compare.from, compare.to]);
  }

  const row = now ?? { revenue: "0.00", orders: 0, average_order: "0.00", customers: 0, units: 0 };
  const defs: Array<{ key: Kpi["key"]; label: string; money: boolean }> = [
    { key: "revenue", label: "Revenue", money: true },
    { key: "orders", label: "Orders", money: false },
    { key: "average_order", label: "Average order", money: true },
    { key: "customers", label: "Customers who ordered", money: false },
    { key: "units", label: "Units sold", money: false },
  ];
  const kpis = defs.map(({ key, label, money }) => ({
    key,
    label,
    money,
    value: String(row[key]),
    previous: before ? String(before[key]) : null,
    change_pct: before ? change(row[key], before[key]) : null,
  }));
  return { period, compare, kpis };
}

// --- get_sales_forecast --------------------------------------------------------

export interface Forecast {
  history: Array<{ month: string; orders: number; revenue: string }>;
  forecast: Array<{ month: string; revenue: string }>;
  next_month: { month: string; revenue: string } | null;
  trend_per_month: string;
  basis_months: number;
  method: string;
}

/** "2026-03" plus n months. */
function addMonths(month: string, n: number): string {
  const [y, m] = month.split("-").map(Number) as [number, number];
  const d = new Date(Date.UTC(y, m - 1 + n, 1));
  return iso(d).slice(0, 7);
}

/** Money text from cents, never negative (a forecast below zero means no sales). */
const moneyFromCents = (cents: number) => (Math.max(Math.round(cents), 0) / 100).toFixed(2);

/**
 * A simple, explainable forecast: a straight line fitted (least squares) to
 * the last `basisMonths` months' revenue, months without a sale counted as 0,
 * extended `monthsAhead` months. It is an estimate for planning, not a
 * promise, and the result says so.
 */
export async function salesForecast(db: Db, orgId: string, basisMonths: number, monthsAhead: number): Promise<Forecast> {
  const rows = await answerQuestion(db, orgId, "monthly_revenue", { limit: 1000 });
  const byMonth = new Map(rows.map((r) => [String(r.month), { orders: Number(r.orders), revenue: String(r.revenue) }]));
  const last = rows.at(-1);
  const method = `A straight line fitted to the last ${basisMonths} months' revenue (months with no sales count as 0), extended ${monthsAhead} month(s). An estimate for planning, not a promise.`;
  if (!last) return { history: [], forecast: [], next_month: null, trend_per_month: "0.00", basis_months: 0, method };

  // The last `basisMonths` calendar months up to the latest month with sales.
  const lastMonth = String(last.month);
  const history: Forecast["history"] = [];
  for (let i = basisMonths - 1; i >= 0; i--) {
    const month = addMonths(lastMonth, -i);
    history.push({ month, ...(byMonth.get(month) ?? { orders: 0, revenue: "0.00" }) });
  }
  // Drop leading empty months from before the company's first sale.
  const firstMonth = String(rows[0]!.month);
  const kept = history.filter((h) => h.month >= firstMonth);

  const ys = kept.map((h) => Math.round(Number(h.revenue) * 100));
  const n = ys.length;
  const meanX = (n - 1) / 2;
  const meanY = ys.reduce((a, b) => a + b, 0) / n;
  let num = 0;
  let den = 0;
  ys.forEach((y, x) => {
    num += (x - meanX) * (y - meanY);
    den += (x - meanX) ** 2;
  });
  const slope = den === 0 ? 0 : num / den;
  const intercept = meanY - slope * meanX;

  const forecast = Array.from({ length: monthsAhead }, (_, k) => ({
    month: addMonths(lastMonth, k + 1),
    revenue: moneyFromCents(intercept + slope * (n + k)),
  }));
  const trend = (Math.round(slope) / 100).toFixed(2);
  return {
    history: kept,
    forecast,
    next_month: forecast[0] ?? null,
    trend_per_month: trend,
    basis_months: n,
    method: method.replace(`last ${basisMonths} months'`, `last ${n} months'`),
  };
}

// --- get_city_performance ------------------------------------------------------

export interface CityRow extends Row {
  city: string;
  customers: number;
  orders: number;
  revenue: string;
  share_pct: number;
}

export interface CityPerformance {
  cities: CityRow[];
  total_cities: number;
  total_revenue: string;
}

// Two fixed statements, one per sort order: the direction is never pasted in.
// The window sums run over every city before LIMIT, so share and totals are
// of the whole company, not just the rows shown.
const cityOrder = (dir: "ASC" | "DESC") => `
  SELECT cu.city,
         count(DISTINCT o.customer_id)::int AS customers,
         count(DISTINCT o.order_id)::int AS orders,
         ${MONEY(REVENUE)} AS revenue,
         round(100 * ${REVENUE} / NULLIF(sum(${REVENUE}) OVER (), 0), 1)::float8 AS share_pct,
         count(*) OVER ()::int AS total_cities,
         ${MONEY(`sum(${REVENUE}) OVER ()`)} AS total_revenue
    FROM ${LINES}
    JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
   WHERE o.org_id = $1 AND ${IN_RANGE}
   GROUP BY cu.city
   ORDER BY ${REVENUE} ${dir}, cu.city
   LIMIT $4`;
const CITY_SQL = { lowest_first: cityOrder("ASC"), highest_first: cityOrder("DESC") } as const;

export type CityOrder = keyof typeof CITY_SQL;
export const CITY_ORDERS = Object.keys(CITY_SQL) as [CityOrder, ...CityOrder[]];

/** Revenue by customer city for the caller's company, weakest or strongest first. */
export async function cityPerformance(
  db: Db,
  orgId: string,
  options: { from?: string | undefined; to?: string | undefined; order: CityOrder; limit: number },
): Promise<CityPerformance> {
  const rows = await db.query<CityRow & { total_cities: number; total_revenue: string }>(CITY_SQL[options.order], [
    orgId,
    options.from ?? null,
    options.to ?? null,
    options.limit,
  ]);
  return {
    cities: rows.map(({ city, customers, orders, revenue, share_pct }) => ({ city, customers, orders, revenue, share_pct: Number(share_pct) })),
    total_cities: rows[0]?.total_cities ?? 0,
    total_revenue: rows[0]?.total_revenue ?? "0.00",
  };
}
