// SalesForecast (step 19): shown with get_sales_forecast results. The past
// months as solid columns and the forecast months as dashed ones, so an
// estimate never looks like a fact, plus KPI cards for the next month and the
// trend. Built only from the widget library (lib.tsx).
import { ColumnChart, KpiGrid, Notice, pkr } from "./lib";
import { mount, Shell, useToolResult } from "./shared";

/** get_sales_forecast's structuredContent (ForecastOutput in src/server.ts). */
interface Forecast {
  history: Array<{ month: string; orders: number; revenue: string }>;
  forecast: Array<{ month: string; revenue: string }>;
  next_month: { month: string; revenue: string } | null;
  trend_per_month: string;
  basis_months: number;
  method: string;
}

function SalesForecast() {
  const { result, connectError } = useToolResult<Forecast>("SalesForecast");
  return (
    <Shell title="Sales forecast" result={result} connectError={connectError}>
      {(f) =>
        f.history.length === 0 ? (
          <Notice>No past sales to forecast from yet.</Notice>
        ) : (
          <>
            <KpiGrid
              items={[
                { label: `Forecast for ${f.next_month?.month ?? "next month"}`, value: pkr(f.next_month?.revenue ?? null) },
                { label: "Trend per month", value: pkr(f.trend_per_month) },
                { label: "Months used", value: String(f.basis_months) },
              ]}
            />
            <ColumnChart
              ariaLabel="Revenue by month, then the forecast"
              points={[
                ...f.history.map((h) => ({ label: h.month.slice(2), value: Number(h.revenue), title: `${h.month}: ${pkr(h.revenue)}, ${h.orders} orders` })),
                ...f.forecast.map((p) => ({ label: p.month.slice(2), value: Number(p.revenue), title: `${p.month} (forecast): ${pkr(p.revenue)}`, kind: "forecast" as const })),
              ]}
            />
            <p className="legend">
              <span>Solid: actual sales</span>
              <span>Dashed: forecast (an estimate)</span>
            </p>
            <p className="sub">{f.method}</p>
          </>
        )
      }
    </Shell>
  );
}

mount(<SalesForecast />);
