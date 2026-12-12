// SalesChart: shown with get_sales_summary results. Months are drawn as
// columns (a trend over time); products and customers as horizontal bars (a
// ranking). The "By month / product / customer" buttons call
// get_sales_summary again from inside the widget, through the host, for the
// same date range. Drawn with plain SVG and CSS: no chart library, so the
// bundle stays small and nothing loads from outside the page.
import { useEffect, useState } from "react";
import { ColumnChart, KpiGrid, pkr, RankBars } from "./lib";
import { callTool, mount, Shell, useToolResult } from "./shared";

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

// Step 19: drawn with the library's ColumnChart and RankBars (lib.tsx).
function MonthColumns({ rows }: { rows: Summary["rows"] }) {
  const points = rows.map((row) => ({
    label: labelOf(row, "month").slice(2),
    value: revenueOf(row),
    title: `${labelOf(row, "month")}: ${pkr(row.revenue)}, ${row.orders} orders`,
  }));
  return <ColumnChart points={points} ariaLabel="Revenue by month" />;
}

function Ranking({ rows, groupBy, other }: { rows: Summary["rows"]; groupBy: GroupBy; other: string | null }) {
  // Product and customer names are rendered as text by RankBars, never as HTML.
  const ranked = rows.map((row) => ({ label: labelOf(row, groupBy), value: revenueOf(row), display: pkr(row.revenue) }));
  return <RankBars rows={ranked} ariaLabel={`Revenue by ${groupBy}`} other={other === null ? null : pkr(other)} />;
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
            <KpiGrid
              items={[
                { label: "Revenue", value: pkr(s.totals.revenue) },
                { label: "Orders", value: String(s.totals.orders) },
                { label: "Customers", value: String(s.totals.customers) },
                { label: "Products", value: String(s.totals.products) },
              ]}
            />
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
              <Ranking rows={s.rows} groupBy={s.group_by} other={s.other_revenue} />
            )}
          </>
        );
      }}
    </Shell>
  );
}

mount(<SalesChart />);
