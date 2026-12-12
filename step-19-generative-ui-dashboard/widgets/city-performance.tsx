// CityPerformance (step 19): shown with get_city_performance results. A KPI
// card for the weakest (or strongest) city and a table of cities with their
// share of revenue. Built only from the widget library (lib.tsx). City names
// come from customers' records, so they are rendered as text, never as HTML.
import { DataTable, KpiGrid, Notice, pkr, type Column } from "./lib";
import { mount, Shell, useToolResult } from "./shared";

/** get_city_performance's structuredContent (CityPerformanceOutput in src/server.ts). */
interface CityPerformance {
  from: string | null;
  to: string | null;
  order: "lowest_first" | "highest_first";
  cities: Array<{ city: string; customers: number; orders: number; revenue: string; share_pct: number }>;
  total_cities: number;
  total_revenue: string;
}

type City = CityPerformance["cities"][number];
const COLUMNS: Column<City>[] = [
  { key: "city", label: "City" },
  { key: "customers", label: "Customers", numeric: true },
  { key: "orders", label: "Orders", numeric: true },
  { key: "revenue", label: "Revenue", numeric: true, format: (v) => pkr(v) },
  { key: "share_pct", label: "Share", numeric: true, format: (v) => `${Number(v).toFixed(1)}%` },
];

function CityPerformanceWidget() {
  const { result, connectError } = useToolResult<CityPerformance>("CityPerformance");
  return (
    <Shell title="Sales by city" result={result} connectError={connectError}>
      {(c) => {
        const first = c.cities[0];
        if (!first) return <Notice>No sales in this range. Try a wider date range.</Notice>;
        const range = c.from || c.to ? `${c.from ?? "first sale"} to ${c.to ?? "latest sale"}` : "All dates";
        return (
          <>
            <p className="sub">
              {range} · {c.order === "lowest_first" ? "lowest revenue first" : "highest revenue first"} · {c.cities.length} of {c.total_cities} cities
            </p>
            <KpiGrid
              items={[
                { label: c.order === "lowest_first" ? "Weakest city" : "Strongest city", value: first.city, hint: `${pkr(first.revenue)}, ${first.share_pct.toFixed(1)}% of revenue` },
                { label: "Revenue, all cities", value: pkr(c.total_revenue) },
              ]}
            />
            <DataTable caption="Revenue by city" columns={COLUMNS} rows={c.cities} rowKey={(r) => r.city} />
          </>
        );
      }}
    </Shell>
  );
}

mount(<CityPerformanceWidget />);
