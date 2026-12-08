// SalesChart: shown with get_sales_summary results. Months are drawn as
// columns (a trend over time); products and customers as horizontal bars (a
// ranking). The "By month / product / customer" buttons call
// get_sales_summary again from inside the widget, through the host, for the
// same date range. Drawn with plain SVG and CSS: no chart library, so the
// bundle stays small and nothing loads from outside the page.
import { useEffect, useState } from "react";
import { callTool, mount, pkr, Shell, useToolResult } from "./shared";

type GroupBy = "month" | "product" | "customer";

/** get_sales_summary's structuredContent (its outputSchema in src/server.ts). */
interface Summary {
  group_by: GroupBy;
  title: string;
  from: string | null;
  to: string | null;
  rows: Array<Record<string, string | number | null>>;
  totals: { orders: number; months: number; products: number; customers: number; revenue: string };
  groups: number;
  other_revenue: string | null;
}

const GROUPS: GroupBy[] = ["month", "product", "customer"];

/** The label of one row: its month, product or customer. */
const labelOf = (row: Summary["rows"][number], groupBy: GroupBy) => String(row[groupBy] ?? "");
const revenueOf = (row: Summary["rows"][number]) => Number(row.revenue ?? 0);

function MonthColumns({ rows }: { rows: Summary["rows"] }) {
  const max = Math.max(...rows.map(revenueOf), 1);
  const width = Math.max(rows.length * 44, 240);
  const height = 160;
  return (
    <svg viewBox={`0 0 ${width} ${height + 34}`} width="100%" role="img" aria-label="Revenue by month">
      {rows.map((row, i) => {
        const h = Math.max((revenueOf(row) / max) * height, 1);
        const x = i * 44 + 8;
        return (
          <g key={labelOf(row, "month")}>
            {/* <title> gives each column a tooltip and an accessible name. */}
            <title>{`${labelOf(row, "month")}: ${pkr(row.revenue)}, ${row.orders} orders`}</title>
            <rect x={x} y={height - h} width={28} height={h} rx={3} fill="var(--accent)" />
            <text x={x + 14} y={height + 14} textAnchor="middle" fontSize="10" fill="var(--text-2)">
              {labelOf(row, "month").slice(2)}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

function RankBars({ rows, groupBy, other }: { rows: Summary["rows"]; groupBy: GroupBy; other: string | null }) {
  const max = Math.max(...rows.map(revenueOf), 1);
  return (
    <div className="bars" role="list" aria-label={`Revenue by ${groupBy}`}>
      {rows.map((row) => (
        <div className="bar-row" role="listitem" key={labelOf(row, groupBy)}>
          {/* Product and customer names are rendered as text, never as HTML. */}
          <span className="bar-label" title={labelOf(row, groupBy)}>
            {labelOf(row, groupBy)}
          </span>
          <span className="bar-track" aria-hidden="true">
            <span className="bar" style={{ display: "block", width: `${(revenueOf(row) / max) * 100}%` }} />
          </span>
          <span className="bar-value">{pkr(row.revenue)}</span>
        </div>
      ))}
      {other !== null && (
        <div className="bar-row" role="listitem">
          <span className="bar-label">All others</span>
          <span />
          <span className="bar-value">{pkr(other)}</span>
        </div>
      )}
    </div>
  );
}

function SalesChart() {
  const { app, result, input, connectError } = useToolResult<Summary>("SalesChart");
  // The summary on screen: the model's, until the user picks another grouping.
  const [shown, setShown] = useState<Summary | null>(null);
  const [loading, setLoading] = useState<GroupBy | null>(null);
  const [switchError, setSwitchError] = useState<string | null>(null);

  useEffect(() => {
    if (result.state === "ok") {
      setShown(result.data);
      setSwitchError(null);
    }
  }, [result]);

  async function regroup(groupBy: GroupBy) {
    if (!app || !shown || groupBy === shown.group_by) return;
    setLoading(groupBy);
    setSwitchError(null);
    try {
      const args: Record<string, unknown> = { group_by: groupBy };
      if (shown.from) args.from = shown.from;
      if (shown.to) args.to = shown.to;
      if (input.limit !== undefined) args.limit = input.limit;
      const { data } = await callTool<Summary>(app, "get_sales_summary", args);
      setShown(data);
    } catch (err) {
      setSwitchError(err instanceof Error ? err.message : "Could not load that summary.");
    } finally {
      setLoading(null);
    }
  }

  return (
    <Shell title="Sales summary" result={result} connectError={connectError}>
      {() => {
        const s = shown;
        if (!s) return null;
        const range = s.from || s.to ? `${s.from ?? "first sale"} to ${s.to ?? "latest sale"}` : "All dates";
        return (
          <>
            <p className="sub">
              {s.title} · {range}
            </p>
            <div className="totals">
              <span>
                <strong>{pkr(s.totals.revenue)}</strong>revenue
              </span>
              <span>
                <strong>{s.totals.orders}</strong>orders
              </span>
              <span>
                <strong>{s.totals.customers}</strong>customers
              </span>
              <span>
                <strong>{s.totals.products}</strong>products
              </span>
            </div>
            <div className="row" role="group" aria-label="Group by" style={{ marginTop: 0, marginBottom: 10 }}>
              {GROUPS.map((g) => (
                <button
                  type="button"
                  key={g}
                  className={g === s.group_by ? "primary" : undefined}
                  aria-pressed={g === s.group_by}
                  disabled={loading !== null || !app}
                  onClick={() => regroup(g)}
                >
                  {loading === g ? "Loading…" : `By ${g}`}
                </button>
              ))}
            </div>
            {switchError && (
              <p className="notice error" role="alert">
                {switchError}
              </p>
            )}
            {s.totals.orders === 0 ? (
              <p className="notice">No sales in this range. Try a wider date range.</p>
            ) : s.group_by === "month" ? (
              <MonthColumns rows={s.rows} />
            ) : (
              <RankBars rows={s.rows} groupBy={s.group_by} other={s.other_revenue} />
            )}
          </>
        );
      }}
    </Shell>
  );
}

mount(<SalesChart />);
